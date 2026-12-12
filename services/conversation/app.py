"""Private FastAPI service. Reachable only from the Node coordinator; never exposed publicly."""

from __future__ import annotations

import asyncio
import hmac
import json
import re
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationError
from loguru import logger

from config import Settings, load_settings
from instance import INSTANCE_HEADER, INSTANCE_ID
from logging_setup import configure_logging
from context import SessionContext
from pipeline import Engine, PipecatEngine, PipelineBuildError
from recording_tracks import MAX_INPUT_BYTES, TrackError, parse_request, render_track
from schemas import OPAQUE_ID, AssistRequest, BridgeRequest, ClassifyAnswer, ClinicalReportRequest, DetachMedia, Control, CreateSession, LlmSelection, SpeakUtterance, TrackRequest, TtsPaceRequest, Turn, VoiceProfileRequest
from session_manager import ServiceError, SessionManager


def _authorized(header: str | None, token: str) -> bool:
    if not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[7:].encode(), token.encode())


def create_app(settings: Settings | None = None, engine: Engine | None = None, prepare: bool = True) -> FastAPI:
    configure_logging()
    settings = settings or load_settings()
    manager = SessionManager(settings, engine or PipecatEngine(settings))

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if prepare:
            try:
                await manager.prepare()
            except Exception as error:
                logger.error("startup failed: {}", type(error).__name__)
        try:
            yield
        finally:
            await manager.shutdown()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.manager = manager

    @app.exception_handler(ServiceError)
    async def service_error(_: Request, error: ServiceError) -> JSONResponse:
        return JSONResponse({"code": error.code}, status_code=error.status)

    @app.middleware("http")
    async def guard(request: Request, call_next: Any) -> Any:
        if request.url.path.startswith("/internal") and not _authorized(
            request.headers.get("authorization"), settings.token
        ):
            return JSONResponse({"code": "UNAUTHORIZED"}, status_code=401)
        response = await call_next(request)
        # Every answer, errors included, names the process that produced it: Node pins the one that created the session.
        response.headers[INSTANCE_HEADER] = INSTANCE_ID
        return response

    @app.get("/health/live")
    async def live() -> dict[str, bool]:
        return {"live": True}

    @app.get("/health/ready")
    async def ready() -> JSONResponse:
        ok = manager.ready
        providers = getattr(manager.engine, "providers", None)
        active = getattr(providers, "active_llm", None)
        provider, model = active if isinstance(active, tuple) and len(active) == 2 else (settings.llm_provider, settings.llm_model)
        delta = getattr(manager.engine, "tts_duration_delta", settings.phonon_duration_delta)
        return JSONResponse(
            {"ready": ok, "llmProvider": provider, "llmModel": model, "ttsDurationDelta": delta},
            status_code=200 if ok else 503,
        )

    @app.post("/internal/tts/pace")
    async def tts_pace(body: TtsPaceRequest) -> dict[str, float]:
        return {"durationDelta": manager.set_tts_pace(body.durationDelta)}

    @app.get("/internal/llm")
    async def llm_status() -> dict[str, Any]:
        return await manager.llm_status()

    @app.put("/internal/llm")
    async def llm_select(body: LlmSelection) -> dict[str, Any]:
        return await manager.select_llm(body.provider, body.ollamaModel)

    @app.post("/internal/reports/clinical")
    async def clinical_report(body: ClinicalReportRequest) -> dict[str, Any]:
        return await manager.clinical_report(body)

    @app.post("/internal/sessions")
    async def create(body: CreateSession) -> dict[str, Any]:
        return await manager.create(body)

    @app.post("/internal/sessions/{evaluation_id}/controls")
    async def control(evaluation_id: str, body: Control) -> dict[str, Any]:
        return await manager.control(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/media/detach")
    async def detach(evaluation_id: str, body: DetachMedia) -> dict[str, Any]:
        return await manager.detach_media(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/voice-profile")
    async def voice_profile(evaluation_id: str, body: VoiceProfileRequest) -> dict[str, Any]:
        return manager.reset_voice(evaluation_id, body)

    @app.post("/internal/recordings/track")
    async def recording_track(request: Request) -> Response:
        # One track of a recording, rendered in memory for this request; neither the file nor the track is kept.
        declared = request.headers.get("content-length")
        if declared is None or not declared.isdigit() or int(declared) > MAX_INPUT_BYTES:
            return JSONResponse({"code": "TOO_LARGE"}, status_code=413)
        body = await request.body()
        if len(body) > MAX_INPUT_BYTES:
            return JSONResponse({"code": "TOO_LARGE"}, status_code=413)
        try:
            meta, data = parse_request(body)
            spec = TrackRequest.model_validate(meta)
            wav = await asyncio.to_thread(
                render_track, data, spec.track, [(span.startMs, span.endMs) for span in spec.patient]
            )
        except ValidationError:
            return JSONResponse({"code": "BAD_REQUEST"}, status_code=422)
        except TrackError as error:
            return JSONResponse({"code": error.code}, status_code=422)
        return Response(wav, media_type="audio/wav")

    @app.post("/internal/sessions/{evaluation_id}/turns")
    async def turn(evaluation_id: str, body: Turn) -> dict[str, Any]:
        return await manager.turn(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/speak")
    async def speak(evaluation_id: str, body: SpeakUtterance) -> dict[str, Any]:
        return await manager.speak(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/classify")
    async def classify_answer(evaluation_id: str, body: ClassifyAnswer) -> dict[str, Any]:
        return await manager.classify(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/bridge")
    async def bridge(evaluation_id: str, body: BridgeRequest) -> dict[str, Any]:
        return await manager.bridge(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/assist")
    async def assist(evaluation_id: str, body: AssistRequest) -> dict[str, Any]:
        return await manager.assist(evaluation_id, body)

    @app.websocket("/internal/sessions/{evaluation_id}/audio")
    async def audio(websocket: WebSocket, evaluation_id: str, generation: int = -1, connectionId: str = "") -> None:
        # Everything is validated before accept(): a rejected handshake gets no audio path.
        if not _authorized(websocket.headers.get("authorization"), settings.token):
            await websocket.close(code=4401)
            return
        if not re.fullmatch(OPAQUE_ID, connectionId):
            await websocket.close(code=4400)
            return
        try:
            session, state = manager.open_media(evaluation_id, generation, connectionId)
        except ServiceError as error:
            await websocket.close(code=4000 + error.status)
            return
        await websocket.accept()
        failure: str | None = None
        try:
            await manager.engine.run_pipeline(websocket, state, SessionContext(session, generation))
        except PipelineBuildError:
            failure = "PIPELINE_BUILD_FAILED"
        except Exception as error:
            logger.error("pipeline ended: {}", type(error).__name__)
            failure = "TTS_UNHEALTHY" if str(error) == "TTS_UNHEALTHY" else "PIPELINE_FAILED"
        finally:
            manager.close_media(session, state)
        if failure:
            # Node must learn why the channel closes; a bare close would leave the session "listening".
            try:
                await websocket.send_text(json.dumps(state.message("service.error", code=failure)))
                await websocket.close(code=1011)
            except Exception:
                logger.warning("could not deliver service.error: client already gone")

    return app
