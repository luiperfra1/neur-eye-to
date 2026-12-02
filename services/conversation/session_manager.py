"""One evaluation at a time. Idempotent controls, generation fencing, no persistence."""

from __future__ import annotations

import asyncio
from typing import Any

from loguru import logger

from config import Settings
from pipeline import Engine
from schemas import Control, CreateSession, Turn
from session_state import MediaState


class ServiceError(Exception):
    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


def build_history(bundle: Any) -> list[dict[str, str]]:
    """Prompt comes only from the Node bundle: instructions plus authorized context."""
    parts = [module.content for module in bundle.instructions]
    ctx = bundle.authorizedContext
    if ctx.difficulties or ctx.adaptations:
        parts.append("Contexto autorizado:\n" + "\n".join(ctx.difficulties + ctx.adaptations))
    return [{"role": "system", "content": "\n\n".join(parts)}]


class Session:
    def __init__(self, evaluation_id: str, generation: int, history: list[dict[str, str]]) -> None:
        self.evaluation_id = evaluation_id
        self.generation = generation
        self.history = history
        self.acks: dict[str, dict[str, Any]] = {}
        self.stopped = False
        self.paused = False
        self.media: MediaState | None = None
        self.lock = asyncio.Lock()


class SessionManager:
    def __init__(self, settings: Settings, engine: Engine) -> None:
        self.settings = settings
        self.engine = engine
        self.session: Session | None = None
        self.ready = False

    async def prepare(self) -> None:
        await self.engine.prepare()
        self.ready = True

    def get(self, evaluation_id: str) -> Session:
        s = self.session
        if s is None or s.evaluation_id != evaluation_id:
            raise ServiceError(404, "CONTINUITY_LOST")
        return s

    async def create(self, body: CreateSession) -> dict[str, Any]:
        if not self.ready:
            raise ServiceError(503, "NOT_READY")
        current = self.session
        if current and current.evaluation_id != body.evaluationId and not current.stopped:
            raise ServiceError(409, "BUSY")
        if current and current.evaluation_id == body.evaluationId:
            return {"ready": True, "generation": current.generation}
        self.session = Session(body.evaluationId, body.generation, build_history(body.promptBundle))
        return {"ready": True, "generation": body.generation}

    async def control(self, evaluation_id: str, body: Control) -> dict[str, Any]:
        s = self.get(evaluation_id)
        async with s.lock:
            if body.requestId in s.acks:
                return s.acks[body.requestId]
            if body.generation < s.generation:
                raise ServiceError(409, "STALE_GENERATION")
            if body.action != "interrupt-output":
                s.generation = body.generation
            if body.action in {"pause", "stop"}:
                s.paused = True
                s.stopped = body.action == "stop"
                await self.engine.cancel()
            elif body.action == "resume":
                s.paused = False
            ack = {"requestId": body.requestId, "generation": s.generation, "action": body.action, "ack": True}
            s.acks[body.requestId] = ack
            return ack

    async def turn(self, evaluation_id: str, body: Turn) -> dict[str, Any]:
        s = self.get(evaluation_id)
        if s.stopped or s.paused:
            raise ServiceError(409, "NOT_ACTIVE")
        if body.generation != s.generation:
            raise ServiceError(409, "STALE_GENERATION")
        async with s.lock:
            if body.requestId in s.acks:
                return s.acks[body.requestId]
            s.history.append({"role": "user", "content": body.text})
            try:
                text = await self.engine.complete(s.history[-self.settings.max_context_messages :])
            except Exception as error:
                s.history.pop()
                logger.error("LLM failed: {}", type(error).__name__)
                raise ServiceError(502, "LLM_FAILED") from None
            if not text:
                s.history.pop()
                raise ServiceError(502, "EMPTY_RESPONSE")
            if body.generation != s.generation or s.paused:
                s.history.pop()  # superseded while generating: never confirmed
                raise ServiceError(409, "STALE_GENERATION")
            s.history.append({"role": "assistant", "content": text})
            result = {"requestId": body.requestId, "turnId": body.turnId, "generation": s.generation, "text": text}
            s.acks[body.requestId] = result
            return result
