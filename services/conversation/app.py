"""Private FastAPI service. Reachable only from the Node coordinator; never exposed publicly."""

from __future__ import annotations

import hmac
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse
from loguru import logger

from config import Settings, load_settings
from pipeline import Engine, PipecatEngine
from schemas import Control, CreateSession, Turn
from session_manager import ServiceError, SessionManager
from session_state import MediaState


def _authorized(header: str | None, token: str) -> bool:
    if not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[7:].encode(), token.encode())


def create_app(settings: Settings | None = None, engine: Engine | None = None, prepare: bool = True) -> FastAPI:
    settings = settings or load_settings()
    manager = SessionManager(settings, engine or PipecatEngine(settings))

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if prepare:
            try:
                await manager.prepare()
            except Exception as error:
                logger.error("startup failed: {}", type(error).__name__)
        yield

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
        return await call_next(request)

    @app.get("/health/live")
    async def live() -> dict[str, bool]:
        return {"live": True}

    @app.get("/health/ready")
    async def ready() -> JSONResponse:
        ok = manager.ready
        return JSONResponse({"ready": ok}, status_code=200 if ok else 503)

    @app.post("/internal/sessions")
    async def create(body: CreateSession) -> dict[str, Any]:
        return await manager.create(body)

    @app.post("/internal/sessions/{evaluation_id}/controls")
    async def control(evaluation_id: str, body: Control) -> dict[str, Any]:
        return await manager.control(evaluation_id, body)

    @app.post("/internal/sessions/{evaluation_id}/turns")
    async def turn(evaluation_id: str, body: Turn) -> dict[str, Any]:
        return await manager.turn(evaluation_id, body)

    @app.websocket("/internal/sessions/{evaluation_id}/audio")
    async def audio(websocket: WebSocket, evaluation_id: str, generation: int = -1) -> None:
        # Everything is validated before accept(): a rejected handshake gets no audio path.
        if not _authorized(websocket.headers.get("authorization"), settings.token):
            await websocket.close(code=4401)
            return
        session = manager.session
        if session is None or session.evaluation_id != evaluation_id or session.stopped:
            await websocket.close(code=4404)
            return
        if generation != session.generation or session.paused:
            await websocket.close(code=4409)
            return
        if session.media is not None:
            await websocket.close(code=4409)
            return
        await websocket.accept()
        state = MediaState(evaluation_id, generation)
        session.media = state
        try:
            await manager.engine.run_pipeline(websocket, state, list(session.history))
        except Exception as error:
            logger.error("pipeline ended: {}", type(error).__name__)
        finally:
            session.media = None

    return app
