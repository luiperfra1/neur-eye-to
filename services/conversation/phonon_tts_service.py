"""Phonon TTS adapted from the donor (MIT) with real cancellation and producer error propagation."""

from __future__ import annotations

import asyncio
import re
import threading
from collections.abc import AsyncGenerator
from typing import Any

import numpy as np
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame
from pipecat.services.tts_service import TTSService

MAX_QUEUED_CHUNKS = 16
_END = object()


class TTSCancelTimeout(RuntimeError):
    """The synthesizer thread did not stop in time; the service must not be reused."""


def clean_for_speech(text: str) -> str:
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    for token in ("<think>", "</think>", "*", "#"):
        text = text.replace(token, "")
    return text.strip()


class PhononTTSService(TTSService):
    def __init__(
        self,
        engine: Any,
        voice_index: int = 0,
        sample_rate: int = 24000,
        cancel_timeout_secs: float = 5.0,
        **kwargs: Any,
    ) -> None:
        super().__init__(sample_rate=sample_rate, **kwargs)
        # The loaded ptts.TTS is injected so reconnections never reload the model.
        self._engine = engine
        voices = engine.voices
        if not 0 <= voice_index < len(voices):
            raise ValueError("voice_index is out of range")
        self._voice = voices[voice_index]
        self._target_sr = sample_rate
        self._cancel_timeout = cancel_timeout_secs
        self.unhealthy = False

    def can_generate_metrics(self) -> bool:
        return True

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        speech = clean_for_speech(text)
        if not speech:
            return
        if self.unhealthy:
            yield ErrorFrame(error="TTS_UNAVAILABLE")
            return
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[Any] = asyncio.Queue()
        slots = threading.Semaphore(MAX_QUEUED_CHUNKS)
        stop = threading.Event()
        failure: list[BaseException] = []

        def post(item: Any) -> None:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
            except RuntimeError:  # loop already closed
                stop.set()

        def produce() -> None:
            try:
                with self._engine.stream(speech, voice=self._voice) as stream:
                    sr = int(getattr(stream, "sample_rate", self._target_sr))
                    for pcm in stream:
                        while not slots.acquire(timeout=0.1):
                            if stop.is_set():
                                return
                        if stop.is_set():
                            return
                        pcm16 = (np.clip(pcm, -1.0, 1.0) * 32767.0).astype(np.int16)
                        post((pcm16.tobytes(), sr))
            except BaseException as error:  # propagated to the consumer, never swallowed
                failure.append(error)
            finally:
                post(_END)

        producer = loop.run_in_executor(None, produce)
        await self.start_ttfb_metrics()
        first = True
        try:
            while True:
                item = await queue.get()
                if item is _END:
                    break
                slots.release()
                audio, sample_rate = item
                if first:
                    await self.stop_ttfb_metrics()
                    first = False
                # The base class resamples frames that carry the provider's real rate.
                yield TTSAudioRawFrame(
                    audio=audio, sample_rate=sample_rate, num_channels=1, context_id=context_id
                )
            if failure:
                logger.error("TTS producer failed: {}", type(failure[0]).__name__)
                yield ErrorFrame(error="TTS_FAILED")
        finally:
            stop.set()
            try:
                await asyncio.wait_for(asyncio.shield(producer), self._cancel_timeout)
            except asyncio.TimeoutError:
                self.unhealthy = True
                logger.error("TTS producer did not stop within {}s", self._cancel_timeout)
                raise TTSCancelTimeout from None
            except Exception:
                pass
