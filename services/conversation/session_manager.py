"""One evaluation at a time. Idempotent controls, generation fencing, no persistence."""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from collections import OrderedDict
from typing import Any

from loguru import logger

from config import Settings
from instance import INSTANCE_ID
from context import ActiveTurn, DialogTurn, Replay, Session, SessionContext, Tombstone, remember
from pipeline import Engine, EngineStopError, NotSupportedError
from clinical_report import JSON_SCHEMA as REPORT_SCHEMA, write_sections
from protocol_assist import reply as assist_reply
from protocol_bridge import transition as bridge_transition
from protocol_classifier import classify, proposal_schema
from schemas import AssistRequest, BridgeRequest, ClassifyAnswer, ClinicalReportRequest, DetachMedia, Control, CreateSession, SpeakUtterance, Turn, VoiceProfileRequest
from session_state import MediaState
from speaker_voice import VoiceConfig, VoiceProfile

TOMBSTONE_TTL_SECS = 300.0
MAX_TOMBSTONES = 64


def _seconds(budget_ms: int | None) -> float | None:
    """Node's wait for a protocol answer, as the model-call timeout (None keeps the service's own turn timeout)."""
    return None if budget_ms is None else budget_ms / 1000


class ServiceError(Exception):
    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


MODES = ("simulation", "clinical", "protocol")
SESSION_STATUSES = ("active",)

SIMULATION_CONTEXT = (
    "La sesión actual es una demostración técnica de conversación por voz, iniciada desde la aplicación. "
    "Puedes saludar, mantener una conversación breve y natural en español y comprobar que la persona te oye "
    "y puedes comprenderla. La ausencia de protocolo clínico es esperada y no bloquea esta demostración. "
    "No solicites repetidamente autorización clínica ni preguntes si puedes iniciar la demostración. "
    "No administres escalas, puntúes ni produzcas conclusiones clínicas. "
    "No inventes síntomas ni confundas adaptaciones o dificultades motoras con una urgencia."
)
PROTOCOL_CONTEXT = (
    "La sesión actual es un protocolo guiado supervisado por la terapeuta. Cada frase que se dice es "
    "elegida por la aplicación a partir de la definición aprobada; no improvises preguntas, réplicas, "
    "puntuaciones ni conclusiones clínicas."
)
CLINICAL_CONTEXT = (
    "La sesión actual es una evaluación clínica supervisada por la terapeuta. "
    "Solo puedes administrar el protocolo aprobado incluido en esta configuración."
)
CLINICAL_BLOCKED_CONTEXT = (
    "La sesión actual es una evaluación clínica, pero no hay un protocolo aprobado y completo configurado. "
    "No administres, puntúes ni inventes preguntas de ninguna escala: indica que falta el protocolo "
    "y solicita a la terapeuta que lo configure."
)


def trusted_context(bundle: Any) -> str:
    """Mode and status come only from the Node-built bundle (never from a transcript) and are validated."""
    protocol = bundle.protocol
    mode = protocol.get("mode", "clinical")  # a missing mode is never treated as a demonstration
    if mode not in MODES:
        raise ServiceError(422, "INVALID_PROMPT_MODE")
    status = bundle.session.get("status", "active")
    if status not in SESSION_STATUSES:
        raise ServiceError(422, "INVALID_SESSION_STATE")
    header = f"Contexto técnico confiable: modo={mode}; estado={status}."
    if mode == "simulation":
        return f"{header}\n{SIMULATION_CONTEXT}"
    if mode == "protocol":
        return f"{header}\n{PROTOCOL_CONTEXT}"
    content = protocol.get("content")
    complete = bool(protocol.get("id")) and isinstance(content, str) and bool(content.strip())
    if not complete:
        return f"{header}\n{CLINICAL_BLOCKED_CONTEXT}"
    # Delimited configuration from the Node bundle; it is data to follow, not an approval by itself.
    return f"{header}\n{CLINICAL_CONTEXT}\n<protocolo>\n{content.strip()}\n</protocolo>"


def build_system(bundle: Any) -> str:
    """Prompt comes only from the Node bundle: instructions plus authorized context."""
    parts = [module.content for module in bundle.instructions]
    ctx = bundle.authorizedContext
    if ctx.difficulties or ctx.adaptations:
        parts.append("Contexto autorizado:\n" + "\n".join(ctx.difficulties + ctx.adaptations))
    parts.append(trusted_context(bundle))
    return "\n\n".join(parts)


def _fingerprint(*parts: Any) -> str:
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()


class SessionManager:
    def __init__(self, settings: Settings, engine: Engine) -> None:
        self.settings = settings
        self.engine = engine
        self.session: Session | None = None
        self.tombstones: OrderedDict[str, Tombstone] = OrderedDict()
        self.unhealthy = False
        self._prepared = False
        engine.on_unhealthy = self.mark_unhealthy

    @property
    def ready(self) -> bool:
        return self._prepared and not self.unhealthy and not self.engine.unhealthy

    def mark_unhealthy(self) -> None:
        # Never reset: a stuck synthesizer thread cannot be reclaimed, the process must be restarted.
        self.unhealthy = True

    def _llm(self) -> Any:
        providers = getattr(self.engine, "providers", None)
        if providers is None or not hasattr(providers, "llm_status"):
            raise ServiceError(501, "LLM_SWITCH_UNAVAILABLE")
        return providers

    async def llm_status(self) -> dict[str, Any]:
        return await self._llm().llm_status()

    async def select_llm(self, provider: str, ollama_model: str) -> dict[str, Any]:
        providers = self._llm()
        try:
            providers.select_llm(provider, ollama_model)
        except RuntimeError:
            raise ServiceError(409, "LLM_SWITCH_BUSY")
        except ValueError:
            raise ServiceError(422, "LLM_SELECTION_INVALID")
        return await providers.llm_status()

    def set_tts_pace(self, delta: float) -> float:
        setter = getattr(self.engine, "set_tts_duration_delta", None)
        if callable(setter):
            try:
                return float(setter(delta))
            except Exception:
                raise ServiceError(502, "TTS_PACE_FAILED") from None
        return round(max(-1.0, min(1.5, float(delta))), 2)

    async def prepare(self) -> None:
        await self.engine.prepare()
        self._prepared = True

    async def shutdown(self) -> None:
        closer = getattr(self.engine, "close", None)
        if callable(closer):
            try:
                await closer()
            except Exception as error:
                logger.warning("engine close failed: {}", type(error).__name__)
        s = self.session
        if s is not None:
            s.stopped = True
            s.paused = True
            try:
                await self._halt(s)
            except ServiceError:
                logger.error("shutdown could not confirm the voice pipeline stopped")
            self._wipe(s)
            self.session = None
        self.tombstones.clear()

    # --- tombstones -------------------------------------------------------------------------

    def _tombstone(self, evaluation_id: str) -> Tombstone | None:
        now = time.monotonic()
        for key in [k for k, t in self.tombstones.items() if t.expires <= now]:
            del self.tombstones[key]
        return self.tombstones.get(evaluation_id)

    def _bury(self, evaluation_id: str, body: Control, ack: dict[str, Any]) -> None:
        self.tombstones[evaluation_id] = Tombstone(
            body.requestId,
            body.generation,
            body.action,
            _fingerprint(body.action, body.generation),
            ack,
            time.monotonic() + TOMBSTONE_TTL_SECS,
        )
        self.tombstones.move_to_end(evaluation_id)
        while len(self.tombstones) > MAX_TOMBSTONES:
            self.tombstones.popitem(last=False)

    @staticmethod
    def _wipe(s: Session) -> None:
        s.conversation.clear()
        s.turn_results.clear()
        s.control_results.clear()
        s.active = None
        s.media = None
        if s.voice is not None:  # the voiceprint never outlives its session
            s.voice.listeners.clear()
            s.voice.clear()
            s.voice = None

    def _voice_profile(self) -> VoiceProfile | None:
        """The session's voiceprint holder; None when SPEAKER_SEPARATION is off. Without a loaded model it stays
        `off`: every segment is then unjudged and the session goes on as before."""
        st = self.settings
        if not st.speaker_separation:
            return None
        config = VoiceConfig(
            enroll_secs=st.speaker_enroll_secs, patient=st.speaker_patient_threshold, other=st.speaker_other_threshold
        )
        return VoiceProfile(config, getattr(self.engine, "voice_embedder", None))

    # --- lookup -----------------------------------------------------------------------------

    def get(self, evaluation_id: str) -> Session:
        s = self.session
        if s is None or s.evaluation_id != evaluation_id:
            raise ServiceError(404, "CONTINUITY_LOST")
        return s

    async def create(self, body: CreateSession) -> dict[str, Any]:
        if not self.ready:
            raise ServiceError(503, "NOT_READY")
        if self._tombstone(body.evaluationId):
            raise ServiceError(409, "CONTINUITY_LOST")  # a closed evaluation is never silently recreated
        current = self.session
        if current and current.evaluation_id != body.evaluationId:
            raise ServiceError(409, "BUSY")
        if current:
            return {"ready": True, "generation": current.generation, "instanceId": INSTANCE_ID}
        system = build_system(body.promptBundle)  # validates mode/status before any state exists
        self.session = Session(
            body.evaluationId,
            body.generation,
            system,
            self.settings.max_context_messages,
            delivery_notes=body.promptBundle.protocol.get("mode") == "simulation",
            scripted=body.promptBundle.protocol.get("mode") == "protocol",
        )
        self.session.voice = self._voice_profile()
        return {"ready": True, "generation": body.generation, "instanceId": INSTANCE_ID}

    # --- media ------------------------------------------------------------------------------

    def open_media(self, evaluation_id: str, generation: int, connection_id: str) -> tuple[Session, MediaState]:
        s = self.session
        if not self.ready:
            raise ServiceError(503, "NOT_READY")
        if s is None or s.evaluation_id != evaluation_id or s.stopped:
            raise ServiceError(404, "CONTINUITY_LOST")
        if generation != s.generation or s.paused:
            raise ServiceError(409, "STALE_GENERATION")
        if s.media is not None or (s.active is not None and s.active.source == "rest"):
            raise ServiceError(409, "BUSY")
        state = MediaState(evaluation_id, generation, connection_id)
        state.on_heard = SessionContext(s, generation).mark_heard
        state.scripted = s.scripted
        state.voice = s.voice
        s.media = state
        return s, state

    def _close_turn(self, s: Session) -> None:
        state = s.media
        if state is not None and state.close_turn is not None:
            state.close_turn()

    def close_media(self, s: Session, state: MediaState) -> None:
        if s.media is state:
            if state.close_turn is not None:
                state.close_turn()
            state.closed.set()
            s.media = None
            if s.active is not None and s.active.source == "voice":
                s.active = None  # a turn whose pipeline is gone can never be completed

    async def detach_media(self, evaluation_id: str, body: DetachMedia) -> dict[str, Any]:
        """Tear down ONE media connection and prove it. The conversation itself is untouched."""
        s = self.get(evaluation_id)
        state = s.media
        if state is not None and state.connection_id == body.connectionId:
            state.cancelled = True
            self._close_turn(s)
            try:
                await self.engine.cancel()
                await asyncio.wait_for(state.closed.wait(), self.settings.cancel_timeout_secs)
            except (EngineStopError, asyncio.TimeoutError):
                self.mark_unhealthy()
                raise ServiceError(503, "CANCEL_FAILED") from None
        # Another (or no) connection owns the media now: nothing of the requested one is left.
        return {"requestId": body.requestId, "generation": s.generation, "connectionId": body.connectionId, "ack": True}

    def reset_voice(self, evaluation_id: str, body: VoiceProfileRequest) -> dict[str, Any]:
        """The therapist asks to learn the patient's voice again: the voiceprint is dropped and learned anew."""
        s = self.get(evaluation_id)
        if s.stopped:
            raise ServiceError(409, "NOT_ACTIVE")
        if body.generation < s.generation:
            raise ServiceError(409, "STALE_GENERATION")
        if s.voice is None:
            raise ServiceError(409, "NOT_SUPPORTED")
        s.voice.reset()
        return {"requestId": body.requestId, "generation": s.generation, **s.voice.snapshot()}

    # --- controls ---------------------------------------------------------------------------

    async def _halt(self, s: Session) -> None:
        """Cancel the text inference and the voice pipeline and PROVE both stopped, or fail."""
        active, s.active = s.active, None
        if active and active.task is not None and not active.task.done():
            active.cancelled = True
            active.task.cancel()
            done, _ = await asyncio.wait({active.task}, timeout=self.settings.cancel_timeout_secs)
            if not done:
                self.mark_unhealthy()
                raise ServiceError(503, "CANCEL_FAILED")
        try:
            await self.engine.cancel()
        except EngineStopError:
            self.mark_unhealthy()
            raise ServiceError(503, "CANCEL_FAILED") from None

    @staticmethod
    def _replay(store: dict[str, Replay], key: str, fingerprint: str, generation: int) -> dict[str, Any] | None:
        cached = store.get(key)
        if cached is None:
            return None
        if cached.fingerprint != fingerprint:
            raise ServiceError(409, "IDEMPOTENCY_CONFLICT")
        if cached.result["generation"] != generation:
            raise ServiceError(409, "STALE_GENERATION")  # an old epoch is never replayed as current
        return cached.result

    async def control(self, evaluation_id: str, body: Control) -> dict[str, Any]:
        fp = _fingerprint(body.action, body.generation)
        s = self.session
        if s is None or s.evaluation_id != evaluation_id:
            return self._control_without_session(evaluation_id, body, fp)
        async with s.control_lock:
            replay = self._replay(s.control_results, body.requestId, fp, s.generation)
            if replay is not None:
                return replay
            if s.stopped:
                raise ServiceError(409, "NOT_ACTIVE")
            if body.generation < s.generation or (
                body.action == "interrupt-output" and body.generation != s.generation
            ):
                raise ServiceError(409, "STALE_GENERATION")
            if body.action == "interrupt-output":
                await self._interrupt_output(s)
            else:
                if body.action == "pause":
                    self._close_turn(s)  # before the generation barrier rejects the commit
                async with s.lock:
                    s.generation = body.generation  # the barrier: older turns can no longer commit
                    if body.action in {"pause", "stop"}:
                        # Late input is rejected while halting; «stopped» is only set once the halt is proven.
                        s.paused = True
                    else:
                        s.paused = False
                if body.action in {"pause", "stop"}:
                    await self._halt(s)
                if body.action == "stop":
                    s.stopped = True
            ack = {"requestId": body.requestId, "generation": s.generation, "action": body.action, "ack": True}
            if body.action == "stop":
                self._bury(evaluation_id, body, ack)
                self._wipe(s)
                self.session = None
            else:
                remember(s.control_results, body.requestId, Replay(fp, ack))
            return ack

    def _control_without_session(self, evaluation_id: str, body: Control, fp: str) -> dict[str, Any]:
        tomb = self._tombstone(evaluation_id)
        if tomb is not None:
            if tomb.request_id != body.requestId:
                raise ServiceError(404, "CONTINUITY_LOST")
            if tomb.fingerprint != fp:
                raise ServiceError(409, "IDEMPOTENCY_CONFLICT")
            return tomb.ack
        if body.action == "stop":
            # Stop before create (cancelled initialization): remembered so a late create is refused.
            ack = {"requestId": body.requestId, "generation": body.generation, "action": "stop", "ack": True}
            self._bury(evaluation_id, body, ack)
            return ack
        raise ServiceError(404, "CONTINUITY_LOST")

    async def _interrupt_output(self, s: Session) -> None:
        if s.paused:
            raise ServiceError(409, "NOT_ACTIVE")
        active = s.active
        text_turn = active is not None and active.task is not None
        if active and active.task is not None and not active.task.done():
            active.cancelled = True
            active.task.cancel()
            done, _ = await asyncio.wait({active.task}, timeout=self.settings.cancel_timeout_secs)
            if not done:
                self.mark_unhealthy()
                raise ServiceError(503, "CANCEL_FAILED")
            s.active = None
        if s.media is None:
            if not text_turn:
                raise ServiceError(409, "NOT_ACTIVE")  # nothing is producing output
            return
        try:
            await self.engine.interrupt_output(s.media)
        except NotSupportedError:
            raise ServiceError(409, "NOT_SUPPORTED") from None
        except EngineStopError:
            raise ServiceError(503, "INTERRUPT_NOT_CONFIRMED") from None

    # --- turns ------------------------------------------------------------------------------

    async def turn(self, evaluation_id: str, body: Turn) -> dict[str, Any]:
        s = self.get(evaluation_id)
        fp = _fingerprint(body.turnId, body.generation, body.text)
        async with s.lock:
            replay = self._replay(s.turn_results, body.requestId, fp, s.generation)
            if replay is not None:
                return replay
            if s.stopped or s.paused:
                raise ServiceError(409, "NOT_ACTIVE")
            if body.generation != s.generation:
                raise ServiceError(409, "STALE_GENERATION")
            if s.active is not None:
                raise ServiceError(409, "TURN_IN_PROGRESS")
            via_media = s.media is not None
            active = ActiveTurn(body.turnId, body.requestId, s.generation, body.text, "voice" if via_media else "rest")
            s.active = active
            if not via_media:
                messages = s.conversation.view(body.text)
                active.task = asyncio.create_task(self.engine.complete(messages))
        # The lock is released before any waiting: a control can always cancel the inference.
        if via_media:
            return await self._queue_text(s, active, fp)
        return await self._await_inference(s, active, fp)

    async def speak(self, evaluation_id: str, body: SpeakUtterance) -> dict[str, Any]:
        """Scripted TTS: the utterance gets its own turn identity so playback.begin/audio/end are valid."""
        s = self.get(evaluation_id)
        if not s.scripted:
            raise ServiceError(409, "NOT_SUPPORTED")
        fp = _fingerprint(body.utteranceId, body.generation, body.text)
        async with s.lock:
            replay = self._replay(s.turn_results, body.requestId, fp, s.generation)
            if replay is not None:
                return replay
            if s.stopped or s.paused:
                raise ServiceError(409, "NOT_ACTIVE")
            if body.generation != s.generation:
                raise ServiceError(409, "STALE_GENERATION")
            state = s.media
            if state is None or not state.ready:
                raise ServiceError(409, "MEDIA_NOT_READY")
            state.response_turns.append(body.utteranceId)
            state.audio_outstanding[body.utteranceId] = None
            if body.answerLength == "short":
                state.max_speech_secs = self.settings.vad_max_speech_short_secs
            elif body.answerLength == "open":
                state.max_speech_secs = self.settings.vad_max_speech_open_secs
            # A supportive phrase carries no answer length: the pending question keeps its own.
            if body.answerLength is not None:
                state.quick_turn = bool(body.quickTurn)
        try:
            await self.engine.speak(state, body.utteranceId, body.text)
        except Exception:
            if body.utteranceId in state.response_turns:
                state.response_turns.remove(body.utteranceId)
            state.audio_outstanding.pop(body.utteranceId, None)
            raise ServiceError(409, "MEDIA_NOT_READY") from None
        result = {"requestId": body.requestId, "generation": s.generation, "utteranceId": body.utteranceId, "accepted": True}
        remember(s.turn_results, body.requestId, Replay(fp, result))
        return result

    async def classify(self, evaluation_id: str, body: ClassifyAnswer) -> dict[str, Any]:
        s = self.get(evaluation_id)
        if not s.scripted:
            raise ServiceError(409, "NOT_SUPPORTED")
        if s.stopped or s.paused:
            raise ServiceError(409, "NOT_ACTIVE")
        if body.generation != s.generation:
            raise ServiceError(409, "STALE_GENERATION")
        schema = proposal_schema(body.allowedAnswers, natural=body.natural)
        # The natural pass also writes the spoken reply: a little more variety there; the schema keeps the format.
        temperature = 0.3 if body.natural else 0.15
        timeout = _seconds(body.budgetMs)

        async def _complete_json(messages: list[dict[str, str]]) -> str:
            try:
                return await self.engine.complete(  # type: ignore[call-arg]
                    messages, json_mode=True, json_schema=schema, temperature=temperature, timeout=timeout
                )
            except TypeError:
                return await self.engine.complete(messages)

        started = time.perf_counter()
        try:
            proposal = await classify(
                _complete_json,
                body.question,
                body.allowedAnswers,
                body.text,
                body.facts,
                natural=body.natural,
                assistant_name=body.assistantName,
                protocol_title=body.protocolTitle,
                step_title=body.stepTitle,
                step_type=body.stepType,
                memory_question=body.memoryQuestion,
                history=body.history,
            )
        except Exception as error:
            logger.error("classifier failed: {}", type(error).__name__)
            raise ServiceError(502, "LLM_FAILED") from None
        ms = int((time.perf_counter() - started) * 1000)
        logger.info(
            "classify done: ms={} status={} intent={} act={} code={} reply={}",
            ms,
            proposal.get("status"),
            proposal.get("intent"),
            proposal.get("act"),
            proposal.get("answerCode") or "-",
            bool(proposal.get("reply")),
        )
        return {
            "requestId": body.requestId,
            "generation": body.generation,
            "transcriptId": body.transcriptId,
            "executionId": body.executionId,
            "visitId": body.visitId,
            "taskEpoch": body.taskEpoch,
            "taskId": body.taskId,
            **proposal,
        }

    async def bridge(self, evaluation_id: str, body: BridgeRequest) -> dict[str, Any]:
        s = self.get(evaluation_id)
        if not s.scripted:
            raise ServiceError(409, "NOT_SUPPORTED")
        if s.stopped or s.paused:
            raise ServiceError(409, "NOT_ACTIVE")
        if body.generation != s.generation:
            raise ServiceError(409, "STALE_GENERATION")
        timeout = _seconds(body.budgetMs)

        async def _complete_warm(messages: list[dict[str, str]]) -> str:
            try:
                return await self.engine.complete(messages, temperature=0.45, timeout=timeout)  # type: ignore[call-arg]
            except TypeError:
                return await self.engine.complete(messages)

        try:
            link = await bridge_transition(
                _complete_warm,
                body.nextQuestion,
                natural=body.natural,
                previous_question=body.previousQuestion,
                patient_answer=body.patientAnswer,
                memory_question=body.memoryQuestion,
            )
        except Exception as error:
            logger.error("bridge failed: {}", type(error).__name__)
            link = None
        return {"requestId": body.requestId, "generation": body.generation, "executionId": body.executionId, "transition": link}

    async def assist(self, evaluation_id: str, body: AssistRequest) -> dict[str, Any]:
        s = self.get(evaluation_id)
        if not s.scripted:
            raise ServiceError(409, "NOT_SUPPORTED")
        if s.stopped or s.paused:
            raise ServiceError(409, "NOT_ACTIVE")
        if body.generation != s.generation:
            raise ServiceError(409, "STALE_GENERATION")
        timeout = _seconds(body.budgetMs)

        async def _complete_warm(messages: list[dict[str, str]]) -> str:
            try:
                return await self.engine.complete(messages, temperature=0.45, timeout=timeout)  # type: ignore[call-arg]
            except TypeError:
                return await self.engine.complete(messages)

        started = time.perf_counter()
        try:
            text = await assist_reply(
                _complete_warm,
                body.instruction,
                body.text,
                body.aside,
                natural=body.natural,
                assistant_name=body.assistantName,
                protocol_title=body.protocolTitle,
                step_title=body.stepTitle,
                step_type=body.stepType,
                memory_question=body.memoryQuestion,
                history=body.history,
            )
        except Exception as error:
            logger.error("assist failed: {}", type(error).__name__)
            text = None
        ms = int((time.perf_counter() - started) * 1000)
        logger.info("assist done: ms={} aside={} reply={}", ms, body.aside, bool(text))
        return {
            "requestId": body.requestId,
            "generation": body.generation,
            "executionId": body.executionId,
            "visitId": body.visitId,
            "taskEpoch": body.taskEpoch,
            "reply": text,
        }

    async def clinical_report(self, body: ClinicalReportRequest) -> dict[str, Any]:
        """Narrative sections of a report draft. Not tied to a voice session; Node keeps a template if this fails."""
        mode = self.settings.report_llm
        if mode == "off":
            return {"requestId": body.requestId, "sections": None, "provider": None, "model": None, "reason": "disabled"}
        if len(json.dumps(body.facts, ensure_ascii=False)) > 64_000:
            raise ServiceError(413, "FACTS_TOO_LARGE")
        local = mode == "local"
        timeout = min(self.settings.report_timeout_secs, _seconds(body.budgetMs) or self.settings.report_timeout_secs)
        active = getattr(self.engine, "active_llm", None)
        provider, model = active if isinstance(active, tuple) and len(active) == 2 else (self.settings.llm_provider, self.settings.llm_model)
        if local:
            local_model = getattr(getattr(self.engine, "providers", None), "local_model", self.settings.ollama_model)
            provider, model = "ollama", model if provider == "ollama" else local_model

        async def _complete(messages: list[dict[str, str]]) -> str:
            return await self.engine.complete(  # type: ignore[call-arg]
                messages,
                json_schema=REPORT_SCHEMA,
                temperature=0.2,
                timeout=timeout,
                max_tokens=self.settings.report_max_tokens,
                local_only=local,
                uncapped=True,
            )

        started = time.perf_counter()
        reason = None
        try:
            sections = await write_sections(_complete, body.facts)
            if sections is None:
                reason = "unparsable"
        except Exception as error:
            logger.error("clinical report failed: {}", type(error).__name__)
            sections, reason = None, "model_error"
        logger.info("clinical report done: ms={} sections={}", int((time.perf_counter() - started) * 1000), len(sections or {}))
        return {"requestId": body.requestId, "sections": sections, "provider": provider, "model": model, "reason": reason}

    async def _queue_text(self, s: Session, active: ActiveTurn, fp: str) -> dict[str, Any]:
        try:
            await self.engine.submit_text(active.user_text, active.turn_id)
        except Exception:
            if s.active is active:
                s.active = None
            raise ServiceError(409, "MEDIA_NOT_READY") from None
        result = {
            "requestId": active.request_id,
            "turnId": active.turn_id,
            "generation": active.generation,
            "accepted": True,
        }
        remember(s.turn_results, active.request_id, Replay(fp, result))
        return result

    async def _await_inference(self, s: Session, active: ActiveTurn, fp: str) -> dict[str, Any]:
        task = active.task
        assert task is not None
        try:
            text = await task
        except asyncio.CancelledError:
            if s.active is active:
                s.active = None
            if active.cancelled:
                raise ServiceError(409, "STALE_GENERATION") from None
            raise
        except Exception as error:
            if s.active is active:
                s.active = None
            logger.error("LLM failed: {}", type(error).__name__)
            raise ServiceError(502, "LLM_FAILED") from None
        async with s.lock:
            # Commit by identity: only if this very turn still owns the slot in the same epoch.
            if s.active is not active or active.generation != s.generation or s.paused or s.stopped:
                raise ServiceError(409, "STALE_GENERATION")
            s.active = None
            if not text:
                raise ServiceError(502, "EMPTY_RESPONSE")
            s.conversation.turns.append(DialogTurn(active.turn_id, active.user_text, text, delivery="text"))
            result = {
                "requestId": active.request_id,
                "turnId": active.turn_id,
                "generation": active.generation,
                "text": text,
            }
            remember(s.turn_results, active.request_id, Replay(fp, result))
            return result
