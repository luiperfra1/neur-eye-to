"""Engine: shared models, text completion and the realtime Pipecat pipeline."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable
from typing import Any, Protocol

from loguru import logger

from config import Settings
from context import SessionContext
from instance import INSTANCE_ID
from session_state import MediaState


class EngineStopError(RuntimeError):
    """A stop/interrupt could not be proven: the caller must not acknowledge it."""


class NotSupportedError(RuntimeError):
    pass


class PipelineBuildError(RuntimeError):
    """STT/LLM/TTS construction failed; nothing was started and no ready is ever announced."""


class Engine(Protocol):
    unhealthy: bool
    on_unhealthy: Callable[[], None] | None

    async def prepare(self) -> None: ...
    async def complete(self, messages: list[dict[str, str]]) -> str: ...
    async def run_pipeline(self, websocket: Any, state: MediaState, context: SessionContext) -> None: ...
    async def submit_text(self, text: str, turn_id: str) -> None: ...
    async def speak(self, state: MediaState, utterance_id: str, text: str) -> None: ...
    async def interrupt_output(self, state: MediaState) -> None: ...
    async def cancel(self) -> None: ...


class RealProviders:
    """The real models. Tests replace this object with fakes while the pipeline stays Pipecat's."""

    def __init__(self, settings: Settings, http_client: Any = None) -> None:
        self.settings = settings
        self._http_client = http_client
        self._tts_engine: Any = None
        self._client: Any = None

    async def prepare(self) -> None:
        import ptts
        from openai import AsyncOpenAI

        from stt_factory import warm_stt

        self._client = AsyncOpenAI(
            base_url=self.settings.llm_base_url, api_key="ollama", http_client=self._http_client
        )
        phonon_uri = self.settings.phonon_model_uri
        voice_name = self.settings.phonon_voice
        voice_index = self.settings.phonon_voice_index

        def _load_tts() -> Any:
            engine = ptts.TTS(phonon_uri, lang="es")
            # Validate and warm the configured voice at startup instead of failing on the first spoken turn.
            if voice_name:
                with engine.stream("Hola.", voice=voice_name) as stream:
                    next(iter(stream), None)
            elif not 0 <= voice_index < len(engine.voices):
                raise ValueError(f"PHONON_VOICE_INDEX ({voice_index}) is out of range")
            return engine

        self._tts_engine = await asyncio.to_thread(_load_tts)
        await asyncio.to_thread(warm_stt, self.settings)

    async def complete(self, messages: list[dict[str, str]]) -> str:
        from think_filter import ThinkFilter

        response = await self._client.chat.completions.create(
            model=self.settings.llm_model,
            messages=messages,
            max_tokens=self.settings.llm_max_tokens,
            extra_body={"reasoning_effort": self.settings.reasoning_effort},
            timeout=self.settings.turn_timeout_secs,
        )
        text = response.choices[0].message.content or ""
        filt = ThinkFilter()
        return (filt.feed(text) + filt.flush()).strip()

    async def stt(self) -> Any:
        from stt_factory import build_stt

        return await build_stt(self.settings)

    def llm(self) -> Any:
        from pipecat.services.openai.llm import OpenAILLMService

        s = self.settings
        return OpenAILLMService(
            api_key="ollama",
            base_url=s.llm_base_url,
            settings=OpenAILLMService.Settings(
                model=s.llm_model,
                max_completion_tokens=s.llm_max_tokens,
                extra={"extra_body": {"reasoning_effort": s.reasoning_effort}},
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

    async def prepare(self) -> None:
        await self.providers.prepare()

    async def complete(self, messages: list[dict[str, str]]) -> str:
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
        gate = LogicalTurnGate(state)
        if state.scripted:
            from pipecat.turns.user_start import VADUserTurnStartStrategy
            from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy
            from pipecat.turns.user_turn_strategies import UserTurnStrategies
            from vad_limiter import BoundedVADAnalyzer

            bounded_vad = BoundedVADAnalyzer(
                vad,
                get_limit=lambda: (
                    state.max_speech_secs
                    if state.max_speech_secs is not None
                    else self.settings.vad_max_speech_open_secs
                ),
                cooldown_secs=max(1.5, self.settings.user_turn_grace_secs + 0.5),
            )

            # Disable raw-VAD barge-in by default so ambient room noises (dishes, chairs, coughs, speaker bleed)
            # never cut off Marta mid-instruction; therapist controls still interrupt via ControlInterruptionFrame.
            user_params = LLMUserAggregatorParams(
                vad_analyzer=bounded_vad,
                user_turn_strategies=UserTurnStrategies(
                    start=[VADUserTurnStartStrategy(enable_interruptions=self.settings.allow_barge_in)],
                    stop=[
                        SpeechTimeoutUserTurnStopStrategy(
                            user_speech_timeout=self.settings.user_turn_grace_secs, wait_for_transcript=True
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
        self._runner_task = asyncio.create_task(runner.run(), name="voice-runner")
        try:
            await self._runner_task
        finally:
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
