"""Engine: shared models, text completion and the realtime Pipecat pipeline."""

from __future__ import annotations

from typing import Any, Protocol

from config import Settings
from session_state import MediaState


class Engine(Protocol):
    async def prepare(self) -> None: ...
    async def complete(self, messages: list[dict[str, str]]) -> str: ...
    async def run_pipeline(self, websocket: Any, state: MediaState, history: list[dict[str, str]]) -> None: ...
    async def cancel(self) -> None: ...


class PipecatEngine:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._tts_engine: Any = None
        self._worker: Any = None
        self._client: Any = None

    async def prepare(self) -> None:
        import asyncio

        import ptts
        from openai import AsyncOpenAI

        self._client = AsyncOpenAI(base_url=self.settings.llm_base_url, api_key="ollama")

        def load() -> Any:
            return ptts.TTS(self.settings.phonon_model_uri)

        self._tts_engine = await asyncio.to_thread(load)
        from stt_factory import build_stt

        await asyncio.to_thread(build_stt, self.settings)  # warms the shared model

    async def complete(self, messages: list[dict[str, str]]) -> str:
        from think_filter import ThinkFilter

        response = await self._client.chat.completions.create(
            model=self.settings.llm_model,
            messages=messages,
            max_tokens=self.settings.llm_max_tokens,
            extra_body={"reasoning_effort": "none"},
            timeout=self.settings.turn_timeout_secs,
        )
        text = response.choices[0].message.content or ""
        filt = ThinkFilter()
        return (filt.feed(text) + filt.flush()).strip()

    async def run_pipeline(self, websocket: Any, state: MediaState, history: list[dict[str, str]]) -> None:
        from pipecat.audio.vad.silero import SileroVADAnalyzer
        from pipecat.audio.vad.vad_analyzer import VADParams
        from pipecat.pipeline.pipeline import Pipeline
        from pipecat.pipeline.runner import WorkerRunner
        from pipecat.pipeline.worker import PipelineParams, PipelineWorker
        from pipecat.processors.aggregators.llm_context import LLMContext
        from pipecat.processors.aggregators.llm_response_universal import (
            LLMContextAggregatorPair,
            LLMUserAggregatorParams,
        )
        from pipecat.services.openai.llm import OpenAILLMService
        from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport

        from phonon_tts_service import PhononTTSService
        from serializer import RawPCMSerializer
        from stt_factory import build_stt
        from transcript_bridge import AssistantBridge, ErrorBridge, PatientTranscriptBridge, PlaybackBridge

        s = self.settings
        transport = FastAPIWebsocketTransport(
            websocket=websocket,
            params=FastAPIWebsocketParams(
                audio_in_enabled=True,
                audio_out_enabled=True,
                add_wav_header=False,
                serializer=RawPCMSerializer(state),
                audio_in_sample_rate=16000,
                audio_out_sample_rate=24000,
            ),
        )
        llm = OpenAILLMService(
            api_key="ollama",
            base_url=s.llm_base_url,
            settings=OpenAILLMService.Settings(
                model=s.llm_model,
                max_completion_tokens=s.llm_max_tokens,
                extra={"extra_body": {"reasoning_effort": "none"}},
            ),
        )
        tts = PhononTTSService(self._tts_engine, s.phonon_voice_index, 24000, s.tts_cancel_timeout_secs)
        context = LLMContext(messages=list(history))
        aggregators = LLMContextAggregatorPair(
            context,
            user_params=LLMUserAggregatorParams(
                vad_analyzer=SileroVADAnalyzer(params=VADParams(stop_secs=s.vad_stop_secs))
            ),
        )
        pipeline = Pipeline(
            [
                transport.input(),
                ErrorBridge(state),
                build_stt(s),
                PatientTranscriptBridge(state),
                aggregators.user(),
                llm,
                AssistantBridge(state),
                tts,
                PlaybackBridge(state),
                transport.output(),
                aggregators.assistant(),
            ]
        )
        worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000))
        self._worker = worker
        try:
            await WorkerRunner(handle_sigint=False, handle_sigterm=False).run(worker)
        finally:
            self._worker = None
            if tts.unhealthy:
                raise RuntimeError("TTS_UNHEALTHY")

    async def cancel(self) -> None:
        if self._worker is not None:
            await self._worker.cancel()
