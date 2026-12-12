"""Engine: shared models, text completion and the realtime Pipecat pipeline."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Callable
from typing import Any, Protocol

from loguru import logger

from config import Settings
from context import SessionContext
from instance import INSTANCE_ID
from session_state import MediaState
from llm_runtime import LlmSwitcher, OllamaAdmin, Preference, same_model


class EngineStopError(RuntimeError):
    """A stop/interrupt could not be proven: the caller must not acknowledge it."""


class NotSupportedError(RuntimeError):
    pass


class PipelineBuildError(RuntimeError):
    """STT/LLM/TTS construction failed; nothing was started and no ready is ever announced."""


class Engine(Protocol):
    unhealthy: bool
    on_unhealthy: Callable[[], None] | None

    @property
    def active_llm(self) -> tuple[str, str]: ...

    async def prepare(self) -> None: ...
    async def complete(self, messages: list[dict[str, str]]) -> str: ...
    async def run_pipeline(self, websocket: Any, state: MediaState, context: SessionContext) -> None: ...
    async def submit_text(self, text: str, turn_id: str) -> None: ...
    async def speak(self, state: MediaState, utterance_id: str, text: str) -> None: ...
    async def interrupt_output(self, state: MediaState) -> None: ...
    async def cancel(self) -> None: ...


def _llm_extra_body(provider: str, model: str, reasoning_effort: str) -> dict[str, Any] | None:
    if not reasoning_effort:
        return None
    low = model.lower()
    if provider == "gemini":
        # Gemini 2.5/3 Flash models accept reasoning_effort="none" on the OpenAI endpoint to avoid thinking latency.
        if "flash" in low and ("2.5" in low or "gemini-3" in low):
            return {"reasoning_effort": reasoning_effort}
        return None
    # On Ollama, only send reasoning_effort to thinking model families (not qwen2.5 / llama / gemma).
    if any(fam in low for fam in ("qwen3", "deepseek-r1", "gpt-oss", "qwq")):
        return {"reasoning_effort": reasoning_effort}
    return None


# Structured output, from most to least constrained. A backend that rejects a level is moved down for good (logged).
JSON_SCHEMA, JSON_OBJECT, JSON_NONE = 2, 1, 0
_JSON_NAMES = {JSON_SCHEMA: "json_schema", JSON_OBJECT: "json_object", JSON_NONE: "none"}
# Below this, a fallback call cannot finish inside the caller's budget: the original failure is reported instead.
_MIN_FALLBACK_SECS = 1.0


def _response_format(level: int, schema: dict[str, Any] | None) -> dict[str, Any] | None:
    if level >= JSON_SCHEMA and schema is not None:
        return {"type": "json_schema", "json_schema": {"name": "respuesta", "strict": True, "schema": schema}}
    if level >= JSON_OBJECT:
        return {"type": "json_object"}
    return None


def _blames(error: Exception, *words: str) -> bool:
    """Reads the provider's message only to decide which optional parameter to drop; it is never logged."""
    text = str(getattr(error, "message", "") or error).lower()
    return any(word in text for word in words)


def _gemini_outage(error: Exception) -> bool:
    """Failures that say nothing about the request itself: another provider can serve the same messages."""
    from openai import (
        APIConnectionError,
        APIStatusError,
        APITimeoutError,
        AuthenticationError,
        PermissionDeniedError,
        RateLimitError,
    )

    if isinstance(error, (APITimeoutError, APIConnectionError, RateLimitError, AuthenticationError, PermissionDeniedError)):
        return True
    if isinstance(error, asyncio.TimeoutError):
        return True
    return isinstance(error, APIStatusError) and error.status_code >= 500


class RealProviders:
    """The real models. Tests replace this object with fakes while the pipeline stays Pipecat's."""

    def __init__(self, settings: Settings, http_client: Any = None) -> None:
        self.settings = settings
        self._http_client = http_client
        self._tts_engine: Any = None
        self._client: Any = None
        self._active_provider = settings.llm_provider
        self._active_base_url = settings.llm_base_url
        self._active_model = settings.llm_model
        self._active_api_key = settings.llm_api_key
        self._ollama_client: Any = None
        # The local model: primary with Ollama, Gemini's fallback, and the report writer. Switchable at run time.
        self._local_model = settings.ollama_model
        self._switcher = LlmSwitcher(OllamaAdmin(settings.ollama_base_url), Preference(settings.state_dir), self._activate)
        # What each provider rejected once: never sent to it again in this process.
        self._no_extra_body: set[str] = set()
        self._json_ceiling: dict[str, int] = {}
        self._gemini_paused_until = 0.0
        self._last_ollama_call = 0.0
        self._keepalive_task: asyncio.Task[None] | None = None
        self._tts_duration_delta = round(float(settings.phonon_duration_delta), 2)
        self.voice_embedder: Any = None  # speaker model, loaded in prepare() when SPEAKER_SEPARATION is on

    def _new_client(self, base_url: str, api_key: str) -> Any:
        from openai import AsyncOpenAI

        # No SDK retries: a retried call would outlive the budget Node gives each turn.
        return AsyncOpenAI(base_url=base_url, api_key=api_key, http_client=self._http_client, max_retries=0)

    def _apply_preference(self) -> None:
        """The model chosen in Configuración wins over LLM_PROVIDER/LLM_MODEL from the environment."""
        pref = self._switcher.preference.load()
        if not pref:
            return
        self._local_model = pref["ollamaModel"]
        if pref["provider"] == "gemini" and self.settings.gemini_api_key:
            self._active_provider = "gemini"
            self._active_base_url = self.settings.gemini_base_url
            self._active_model = self.settings.gemini_model
            self._active_api_key = self.settings.gemini_api_key
        else:
            self._active_provider = "ollama"
            self._active_base_url = self.settings.ollama_base_url
            self._active_model = self._local_model
            self._active_api_key = "ollama"
        logger.info("LLM preference applied: provider={} local_model={}", self._active_provider, self._local_model)

    async def _activate(self, provider: str, local_model: str) -> None:
        """Swaps the client once the new model is ready; a failed Gemini check leaves the current one in place."""
        if provider == "gemini":
            key = self.settings.gemini_api_key
            if not key:
                raise RuntimeError("Falta una GEMINI_API_KEY válida en el .env del servicio de voz")
            client = self._new_client(self.settings.gemini_base_url, key)
            listed = await client.models.list(timeout=8.0)
            ids = {getattr(m, "id", "").removeprefix("models/").lower() for m in getattr(listed, "data", [])}
            if ids and self.settings.gemini_model.lower() not in ids:
                raise RuntimeError(f"Gemini no ofrece el modelo {self.settings.gemini_model}")
            self._local_model = local_model
            self._ollama_client = None
            self._active_provider, self._active_base_url = "gemini", self.settings.gemini_base_url
            self._active_model, self._active_api_key = self.settings.gemini_model, key
            self._client = client
            self._gemini_paused_until = 0.0
        else:
            self._local_model = local_model
            self._active_provider, self._active_base_url = "ollama", self.settings.ollama_base_url
            self._active_model, self._active_api_key = local_model, "ollama"
            self._client = self._new_client(self.settings.ollama_base_url, "ollama")
            self._ollama_client = None
            await self._warm_ollama()
        logger.info("LLM provider ready: provider={} model={}", self._active_provider, self._active_model)

    async def llm_status(self) -> dict[str, Any]:
        try:
            installed: list[str] | None = await self._switcher.admin.installed()
        except Exception:
            installed = None
        return {
            "active": {"provider": self._active_provider, "model": self._active_model},
            "localModel": self._local_model,
            "localInstalled": None if installed is None else any(same_model(self._local_model, m) for m in installed),
            "installed": installed,
            "ollamaReachable": installed is not None,
            "gemini": {"available": bool(self.settings.gemini_api_key), "model": self.settings.gemini_model},
            "geminiPausedSecs": max(0, round(self._gemini_paused_until - time.monotonic())),
            "preference": self._switcher.preference.load(),
            "job": self._switcher.job.public(),
        }

    def select_llm(self, provider: str, local_model: str) -> None:
        self._switcher.start(provider, local_model)

    async def _init_llm_client(self) -> None:
        self._apply_preference()
        client = self._new_client(self._active_base_url, self._active_api_key)
        if self._active_provider == "gemini":
            try:
                # Free metadata call: confirms the Gemini API key AND verifies that the chosen model ID exists.
                listed = await client.models.list(timeout=5.0)
                raw_ids = [getattr(m, "id", "") for m in getattr(listed, "data", []) if getattr(m, "id", "")]
                normalized = {mid.removeprefix("models/").lower() for mid in raw_ids}
                target = self._active_model.removeprefix("models/").lower()
                if normalized and target not in normalized:
                    flash_ids = sorted(m for m in normalized if "gemini" in m and "flash" in m)[:10]
                    sample = flash_ids or sorted(m for m in normalized if "gemini" in m)[:10]
                    raise LookupError(f"MODEL_NOT_FOUND available={sample}")
            except Exception as error:
                status = getattr(error, "status_code", None)
                detail = f" {error}" if isinstance(error, LookupError) else (f" status={status}" if status is not None else "")
                logger.warning(
                    "Gemini startup check failed ({}{}); falling back to Ollama model={}",
                    type(error).__name__,
                    detail,
                    self._local_model,
                )
                self._active_provider = "ollama"
                self._active_base_url = self.settings.ollama_base_url
                self._active_model = self._local_model
                self._active_api_key = "ollama"
                client = self._new_client(self._active_base_url, self._active_api_key)
        self._client = client
        logger.info("LLM provider ready: provider={} model={}", self._active_provider, self._active_model)
        # A chosen local model that is not installed yet is pulled in the background, without changing anything.
        self._switcher.start_background_check(self._local_model, on_ready=self._local_ready)

    async def _local_ready(self, model: str) -> None:
        if self._active_provider == "ollama" and self._active_model == model:
            await self._warm_ollama()

    @property
    def active_llm(self) -> tuple[str, str]:
        return (self._active_provider, self._active_model)

    @property
    def local_model(self) -> str:
        return self._local_model

    @property
    def tts_duration_delta(self) -> float:
        return self._tts_duration_delta

    def set_tts_duration_delta(self, delta: float) -> float:
        clamped = round(max(-1.0, min(1.5, float(delta))), 2)
        if self._tts_engine is not None and hasattr(self._tts_engine, "set_conditions"):
            try:
                self._tts_engine.set_conditions({"duration_delta": clamped})
            except Exception as error:
                logger.warning("Phonon set_conditions failed: {}", type(error).__name__)
                raise
        self._tts_duration_delta = clamped
        logger.info("Phonon TTS pace updated: duration_delta={:.2f}", clamped)
        return clamped

    async def prepare(self) -> None:
        import ptts

        from stt_factory import warm_stt

        await self._init_llm_client()
        phonon_uri = self.settings.phonon_model_uri
        voice_name = self.settings.phonon_voice
        voice_index = self.settings.phonon_voice_index

        def _load_tts() -> Any:
            delta = self._tts_duration_delta
            try:
                engine = (
                    ptts.TTS(phonon_uri, lang="es", conditions={"duration_delta": delta})
                    if delta != 0.0
                    else ptts.TTS(phonon_uri, lang="es")
                )
            except Exception as error:
                logger.warning("Phonon duration_delta init fallback ({}): using default pace", type(error).__name__)
                engine = ptts.TTS(phonon_uri, lang="es")
                self._tts_duration_delta = 0.0
            # Validate and warm the configured voice at startup instead of failing on the first spoken turn.
            if voice_name:
                with engine.stream("Hola.", voice=voice_name) as stream:
                    next(iter(stream), None)
            elif not 0 <= voice_index < len(engine.voices):
                raise ValueError(f"PHONON_VOICE_INDEX ({voice_index}) is out of range")
            logger.info("Phonon TTS ready: voice={} duration_delta={:.2f}", voice_name or voice_index, self._tts_duration_delta)
            return engine

        self._tts_engine = await asyncio.to_thread(_load_tts)
        await asyncio.to_thread(warm_stt, self.settings)
        await self._load_voice_embedder()
        await self._warm_ollama()

    async def _load_voice_embedder(self) -> None:
        """The local speaker model (SPEAKER_SEPARATION). If it cannot be loaded the service still starts: whose
        voice each segment is stays unknown and sessions go on as before."""
        s = self.settings
        if not s.speaker_separation:
            return
        from speaker_voice import load_embedder

        try:
            self.voice_embedder = await asyncio.to_thread(load_embedder, s.speaker_model_repo, s.speaker_model_file)
            logger.info("speaker model ready: {}", s.speaker_model_repo)
        except Exception as error:
            self.voice_embedder = None
            logger.warning("speaker model unavailable ({}): voices are not told apart", type(error).__name__)

    def _ollama(self) -> Any:
        """The local client: the primary one when Ollama is primary, else a fallback created on first use."""
        if self._active_provider == "ollama":
            return self._client
        if self._ollama_client is None:
            self._ollama_client = self._new_client(self.settings.ollama_base_url, "ollama")
        return self._ollama_client

    def _ollama_in_use(self) -> bool:
        return self._active_provider == "ollama" or time.monotonic() < self._gemini_paused_until

    async def _ping_ollama(self, timeout: float) -> None:
        await self._ollama().chat.completions.create(
            model=self._local_model if self._active_provider != "ollama" else self._active_model,
            messages=[{"role": "user", "content": "ok"}],
            max_tokens=1,
            timeout=timeout,
        )
        self._last_ollama_call = time.monotonic()

    async def _warm_ollama(self) -> None:
        if self._active_provider != "ollama" or self._client is None:
            return
        started = time.perf_counter()
        try:
            await self._ping_ollama(30.0)
            ms = int((time.perf_counter() - started) * 1000)
            logger.info("Ollama model warmed: model={} ms={}", self._active_model, ms)
        except Exception as error:
            logger.warning("Ollama warmup skipped: model={} error={}", self._active_model, type(error).__name__)
        self._start_keepalive()

    def _start_keepalive(self) -> None:
        interval = self.settings.ollama_keepalive_secs
        if interval <= 0 or self._keepalive_task is not None:
            return
        self._keepalive_task = asyncio.create_task(self._keepalive(interval), name="ollama-keepalive")

    async def _keepalive(self, interval: int) -> None:
        """Long motor steps can leave the model idle past Ollama's unload delay; the next question would start cold."""
        while True:
            await asyncio.sleep(interval / 4)
            if not self._ollama_in_use() or time.monotonic() - self._last_ollama_call < interval:
                continue
            try:
                await self._ping_ollama(30.0)
                logger.debug("Ollama keepalive ping")
            except Exception as error:
                logger.warning("Ollama keepalive failed: {}", type(error).__name__)
                self._last_ollama_call = time.monotonic()  # do not retry in a tight loop

    async def close(self) -> None:
        await self._switcher.close()
        task, self._keepalive_task = self._keepalive_task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def complete(
        self,
        messages: list[dict[str, str]],
        *,
        json_mode: bool = False,
        json_schema: dict[str, Any] | None = None,
        temperature: float | None = None,
        timeout: float | None = None,
        max_tokens: int | None = None,
        local_only: bool = False,
        uncapped: bool = False,
    ) -> str:
        """One completion inside `timeout` seconds (capped by the turn timeout), across providers if Gemini fails.

        `local_only` never leaves the server (Ollama); `uncapped` lets an offline task such as a report draft use its
        own budget instead of the conversational turn timeout.
        """
        from think_filter import ThinkFilter

        if uncapped and timeout is not None:
            budget = timeout
        else:
            budget = self.settings.turn_timeout_secs if timeout is None else min(timeout, self.settings.turn_timeout_secs)
        deadline = time.monotonic() + budget
        args = (messages, json_mode, json_schema, temperature, deadline, max_tokens)
        if local_only:
            model = self._active_model if self._active_provider == "ollama" else self._local_model
            text = await self._complete_with("ollama", self._ollama(), model, *args)
        elif self._active_provider == "gemini" and time.monotonic() >= self._gemini_paused_until:
            try:
                text = await self._complete_with("gemini", self._client, self._active_model, *args)
            except Exception as error:
                if not _gemini_outage(error):
                    raise
                pause = self.settings.gemini_cooldown_secs
                self._gemini_paused_until = time.monotonic() + pause
                logger.warning(
                    "Gemini call failed ({}); using Ollama model={} for {}s",
                    type(error).__name__,
                    self._local_model,
                    pause,
                )
                if pause > 0:
                    self._start_keepalive()
                if deadline - time.monotonic() < _MIN_FALLBACK_SECS:
                    raise
                text = await self._complete_with("ollama", self._ollama(), self._local_model, *args)
        elif self._active_provider == "gemini":
            text = await self._complete_with("ollama", self._ollama(), self._local_model, *args)
        else:
            text = await self._complete_with(self._active_provider, self._client, self._active_model, *args)
        filt = ThinkFilter()
        return (filt.feed(text) + filt.flush()).strip()

    async def _complete_with(
        self,
        provider: str,
        client: Any,
        model: str,
        messages: list[dict[str, str]],
        json_mode: bool,
        json_schema: dict[str, Any] | None,
        temperature: float | None,
        deadline: float,
        max_tokens: int | None = None,
    ) -> str:
        """Sends the call; when the backend rejects an optional parameter, drops only that one and remembers it."""
        from openai import BadRequestError

        extra = None if provider in self._no_extra_body else _llm_extra_body(provider, model, self.settings.reasoning_effort)
        wanted = JSON_SCHEMA if json_schema is not None else JSON_OBJECT if json_mode else JSON_NONE
        level = min(wanted, self._json_ceiling.get(provider, JSON_SCHEMA))
        dropped_extra = False
        lowered = False
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError()
            kwargs: dict[str, Any] = {
                "model": model,
                "messages": messages,
                "max_tokens": max_tokens or self.settings.llm_max_tokens,
                "timeout": remaining,
            }
            if temperature is not None:
                kwargs["temperature"] = temperature
            fmt = _response_format(level, json_schema)
            if fmt is not None:
                kwargs["response_format"] = fmt
            if extra:
                kwargs["extra_body"] = extra
            if provider == "ollama":
                self._last_ollama_call = time.monotonic()
            try:
                response = await client.chat.completions.create(**kwargs)
                break
            except BadRequestError as error:
                format_blamed = _blames(error, "response_format", "json", "schema")
                if extra and (level == JSON_NONE or not format_blamed or _blames(error, "reasoning", "thinking")):
                    extra, dropped_extra = None, True
                elif level > JSON_NONE:
                    level, lowered = level - 1, True
                else:
                    raise
        if dropped_extra:
            self._no_extra_body.add(provider)
            logger.warning("{} rejected reasoning_effort; model={} now runs with its default reasoning", provider, model)
        if lowered:
            self._json_ceiling[provider] = level
            logger.warning(
                "{} rejected structured output; model={} now uses response_format={}", provider, model, _JSON_NAMES[level]
            )
        if provider == "ollama":
            self._last_ollama_call = time.monotonic()
        return response.choices[0].message.content or ""

    async def stt(self) -> Any:
        from stt_factory import build_stt

        return await build_stt(self.settings)

    def llm(self) -> Any:
        from pipecat.services.openai.llm import OpenAILLMService

        s = self.settings
        extra_body = _llm_extra_body(self._active_provider, self._active_model, s.reasoning_effort)
        extra = {"extra_body": extra_body} if extra_body else {}
        return OpenAILLMService(
            api_key=self._active_api_key,
            base_url=self._active_base_url,
            settings=OpenAILLMService.Settings(
                model=self._active_model,
                max_completion_tokens=s.llm_max_tokens,
                extra=extra,
            ),
        )

    def tts(self, on_unhealthy: Callable[[], None]) -> Any:
        from phonon_tts_service import PhononTTSService

        s = self.settings
        return PhononTTSService(
            self._tts_engine,
            s.phonon_voice_index,
            24000,
            s.tts_cancel_timeout_secs,
            on_unhealthy=on_unhealthy,
            voice_name=s.phonon_voice or None,
        )

    def vad(self) -> Any:
        from pipecat.audio.vad.silero import SileroVADAnalyzer
        from pipecat.audio.vad.vad_analyzer import VADParams

        s = self.settings
        return SileroVADAnalyzer(
            params=VADParams(
                confidence=s.vad_confidence,
                start_secs=s.vad_start_secs,
                stop_secs=s.vad_stop_secs,
                min_volume=s.vad_min_volume,
            )
        )


class PipecatEngine:
    def __init__(self, settings: Settings, providers: Any = None) -> None:
        self.settings = settings
        self.providers = providers or RealProviders(settings)
        self.unhealthy = False
        self.on_unhealthy: Callable[[], None] | None = None
        self._worker: Any = None
        self._runner_task: asyncio.Task[None] | None = None
        self._disconnect_task: asyncio.Task[None] | None = None
        self._state: MediaState | None = None

    def _mark_unhealthy(self) -> None:
        self.unhealthy = True
        if self.on_unhealthy:
            self.on_unhealthy()

    @property
    def active_llm(self) -> tuple[str, str]:
        active = getattr(self.providers, "active_llm", None)
        return active if isinstance(active, tuple) else (self.settings.llm_provider, self.settings.llm_model)

    @property
    def tts_duration_delta(self) -> float:
        return float(getattr(self.providers, "tts_duration_delta", self.settings.phonon_duration_delta))

    @property
    def voice_embedder(self) -> Any:
        """The speaker model, or None (disabled, not loaded, or providers without one)."""
        return getattr(self.providers, "voice_embedder", None)

    def set_tts_duration_delta(self, delta: float) -> float:
        setter = getattr(self.providers, "set_tts_duration_delta", None)
        if callable(setter):
            return float(setter(delta))
        return round(max(-1.0, min(1.5, float(delta))), 2)

    async def prepare(self) -> None:
        await self.providers.prepare()

    async def close(self) -> None:
        closer = getattr(self.providers, "close", None)
        if callable(closer):
            await closer()

    async def complete(
        self,
        messages: list[dict[str, str]],
        *,
        json_mode: bool = False,
        json_schema: dict[str, Any] | None = None,
        temperature: float | None = None,
        timeout: float | None = None,
        max_tokens: int | None = None,
        local_only: bool = False,
        uncapped: bool = False,
    ) -> str:
        options: dict[str, Any] = {}
        if max_tokens is not None:
            options["max_tokens"] = max_tokens
        if local_only:
            options["local_only"] = True
        if uncapped:
            options["uncapped"] = True
        if json_mode:
            options["json_mode"] = True
        if json_schema is not None:
            options["json_schema"] = json_schema
        if temperature is not None:
            options["temperature"] = temperature
        if timeout is not None:
            options["timeout"] = timeout
        if options:
            try:
                return await self.providers.complete(messages, **options)
            except TypeError:
                # Test doubles that only take the messages. A local-only call is never retried without the
                # restriction: it would let the data reach a remote provider.
                if local_only:
                    raise
        return await self.providers.complete(messages)

    async def run_pipeline(self, websocket: Any, state: MediaState, context: SessionContext) -> None:
        from pipecat.frames.frames import OutputTransportMessageUrgentFrame
        from pipecat.pipeline.pipeline import Pipeline
        from pipecat.pipeline.worker import PipelineParams, PipelineWorker
        from pipecat.processors.aggregators.llm_context import LLMContext
        from pipecat.processors.aggregators.llm_response_universal import (
            LLMContextAggregatorPair,
            LLMUserAggregatorParams,
        )
        from pipecat.workers.runner import WorkerRunner

        from ordered_transport import build_transport
        from transcript_bridge import (
            AssistantBridge,
            ContextSync,
            ErrorBridge,
            LogicalTurnGate,
            PatientTranscriptBridge,
            PlaybackBridge,
        )

        try:
            stt = await self.providers.stt()
            llm = self.providers.llm()
            tts = self.providers.tts(self._mark_unhealthy)
            vad = self.providers.vad()
        except Exception as error:
            logger.error("pipeline construction failed: {}", type(error).__name__)
            raise PipelineBuildError(type(error).__name__) from None
        transport = build_transport(websocket, state)
        voice = state.voice
        judging = voice is not None and voice.embedder is not None and hasattr(stt, "voice")
        # The meter also keeps when the assistant was heard: enrollment only takes answers given after that.
        if (self.settings.speech_features or judging) and hasattr(stt, "meter"):
            from speech_features import SpeechMeter

            state.speech = SpeechMeter(measures=self.settings.speech_features)
            stt.meter = state.speech
        pending: set[asyncio.Task[Any]] = set()

        def send_event(kind: str, fields: dict[str, Any]) -> None:
            # Labels, times, scores and the enrollment state only: never the voiceprint.
            if state.cancelled or not state.ready:
                return
            frame = OutputTransportMessageUrgentFrame(message=state.message(kind, **fields))
            task = asyncio.get_running_loop().create_task(worker.queue_frame(frame))
            pending.add(task)
            task.add_done_callback(pending.discard)

        def profile_changed(snapshot: dict[str, Any]) -> None:
            send_event("voice.profile", snapshot)

        if judging:
            from speaker_voice import VoiceLink

            stt.voice = VoiceLink(voice, state.connection_id, send_event)
        gate = LogicalTurnGate(state, allow_barge_in=self.settings.allow_barge_in)
        if state.scripted:
            from pipecat.turns.user_start import TranscriptionUserTurnStartStrategy, VADUserTurnStartStrategy
            from pipecat.turns.user_turn_strategies import UserTurnStrategies
            from vad_limiter import AdaptiveSpeechTimeoutUserTurnStopStrategy, BoundedVADAnalyzer

            s = self.settings

            def short_answer() -> bool:
                return state.quick_turn

            # Without a VAD (providers that do not offer one, as in tests) there is nothing to bound:
            # the turn then starts from the transcript instead of from detected speech.
            bounded_vad = None if vad is None else BoundedVADAnalyzer(
                vad,
                get_limit=lambda: (
                    state.max_speech_secs
                    if state.max_speech_secs is not None
                    else s.vad_max_speech_open_secs
                ),
                # Closed questions end the turn after a shorter silence; open ones keep room for pauses.
                get_stop_secs=lambda: s.vad_stop_secs_short if short_answer() else s.vad_stop_secs,
                cooldown_secs=max(1.5, s.user_turn_grace_secs + 0.5),
            )

            # Disable raw-VAD barge-in by default so ambient room noises (dishes, chairs, coughs, speaker bleed)
            # never cut off Marta mid-instruction; therapist controls still interrupt via ControlInterruptionFrame.
            user_params = LLMUserAggregatorParams(
                vad_analyzer=bounded_vad,
                user_turn_strategies=UserTurnStrategies(
                    start=[
                        VADUserTurnStartStrategy(enable_interruptions=self.settings.allow_barge_in)
                        if bounded_vad is not None
                        else TranscriptionUserTurnStartStrategy(enable_interruptions=self.settings.allow_barge_in)
                    ],
                    stop=[
                        AdaptiveSpeechTimeoutUserTurnStopStrategy(
                            get_timeout=lambda: s.user_turn_grace_short_secs if short_answer() else s.user_turn_grace_secs,
                            wait_for_transcript=True,
                        )
                    ],
                ),
                empty_user_turn=None,
            )
        else:
            user_params = LLMUserAggregatorParams(vad_analyzer=vad)
        aggregators = LLMContextAggregatorPair(LLMContext(), user_params=user_params)

        @aggregators.user().event_handler("on_user_turn_stopped")
        async def turn_stopped(_aggregator: Any, _strategy: Any, message: Any) -> None:
            await gate.turn_closed(getattr(message, "content", None))

        pipeline = Pipeline(
            [
                transport.input(),
                ErrorBridge(state),
                stt,
                PatientTranscriptBridge(state),
                aggregators.user(),
                gate,
                ContextSync(state, context),
                llm,
                AssistantBridge(state, context),
                tts,
                PlaybackBridge(state),
                transport.output(),
            ]
        )
        worker = PipelineWorker(
            pipeline,
            params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
            enable_rtvi=False,
        )

        @worker.event_handler("on_pipeline_started")
        async def started(_worker: Any, _frame: Any) -> None:
            # StartFrame has crossed every processor: STT/LLM/TTS and the transport are really up.
            state.ready = True
            await _worker.queue_frame(
                OutputTransportMessageUrgentFrame(
                    message=state.message("media.ready", connectionId=state.connection_id, instanceId=INSTANCE_ID)
                )
            )
            if voice is not None:
                await _worker.queue_frame(
                    OutputTransportMessageUrgentFrame(message=state.message("voice.profile", **voice.snapshot()))
                )

        if state.cancelled:
            raise PipelineBuildError("CANCELLED")

        @transport.event_handler("on_client_disconnected")
        async def gone(_transport: Any, _websocket: Any) -> None:
            # The socket is gone: the worker that owns it must stop, or the connection stays "busy".
            state.cancelled = True
            self._disconnect_task = asyncio.create_task(worker.cancel(), name="voice-disconnect")

        self._worker, self._state = worker, state
        runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)
        await runner.add_workers(worker)
        if voice is not None:
            voice.listeners.append(profile_changed)
        self._runner_task = asyncio.create_task(runner.run(), name="voice-runner")
        try:
            await self._runner_task
        finally:
            if voice is not None and profile_changed in voice.listeners:
                voice.listeners.remove(profile_changed)
            for task in list(pending):
                task.cancel()
            if self._disconnect_task is not None:
                await asyncio.gather(self._disconnect_task, return_exceptions=True)
                self._disconnect_task = None
            if self._state is state:  # a late cleanup of an old connection never clears a newer one
                self._worker = self._runner_task = self._state = None
            state.ready = False
            if getattr(tts, "unhealthy", False):
                self._mark_unhealthy()
        if getattr(tts, "unhealthy", False):
            raise RuntimeError("TTS_UNHEALTHY")

    async def submit_text(self, text: str, turn_id: str) -> None:
        from transcript_bridge import TextTurnFrame

        worker, state = self._worker, self._state
        if worker is None or state is None or not state.ready:
            raise EngineStopError("media not ready")
        await worker.queue_frame(TextTurnFrame(text=text, turn_id=turn_id))

    async def speak(self, state: MediaState, utterance_id: str, text: str) -> None:
        from pipecat.frames.frames import TTSSpeakFrame

        worker = self._worker
        if worker is None or self._state is not state or not state.ready:
            raise EngineStopError("media not ready")
        # Direct TTS: the text is not added to the LLM context; Node owns the chat message.
        await worker.queue_frame(TTSSpeakFrame(text=text, append_to_context=False))

    async def interrupt_output(self, state: MediaState) -> None:
        from transcript_bridge import ControlInterruptionFrame

        worker = self._worker
        if worker is None or self._state is not state or not state.ready:
            raise EngineStopError("media not ready")
        nonce = uuid.uuid4().hex
        confirmed = state.arm_clear(nonce)
        await worker.queue_frame(ControlInterruptionFrame(nonce=nonce))
        try:
            await asyncio.wait_for(confirmed.wait(), self.settings.cancel_timeout_secs)
        except asyncio.TimeoutError:
            raise EngineStopError("clear was not confirmed") from None

    async def cancel(self) -> None:
        """Returns only once the runner task has really finished; otherwise raises."""
        task, worker = self._runner_task, self._worker
        if task is None:
            if self.unhealthy:
                raise EngineStopError("engine is unhealthy")
            return
        try:
            async with asyncio.timeout(self.settings.cancel_timeout_secs):
                if not task.done():
                    await worker.cancel()
                await asyncio.wait({task})
        except TimeoutError:
            raise EngineStopError("runner did not finish in time") from None
        if not task.cancelled() and task.exception() is not None:
            raise EngineStopError("runner ended with an error") from None
        if self.unhealthy:
            raise EngineStopError("TTS producer did not stop")
