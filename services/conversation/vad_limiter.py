"""Caps continuous VAD speaking duration so background noise or chatter never stalls transcription."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from loguru import logger
from pipecat.audio.vad.vad_analyzer import VADState


class BoundedVADAnalyzer:
    """Wraps a Pipecat VADAnalyzer and forces a native QUIET transition when speech exceeds `get_limit()`.

    A brief cooldown after forcing QUIET lets `SpeechTimeoutUserTurnStopStrategy` finish transcribing
    and close the turn cleanly even when continuous ambient noise or background voices persist.
    """

    def __init__(
        self,
        inner: Any,
        get_limit: Callable[[], float],
        *,
        cooldown_secs: float = 1.6,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._inner = inner
        self._get_limit = get_limit
        self._cooldown_secs = max(0.2, cooldown_secs)
        self._clock = clock
        self._speaking_since: float | None = None
        self._cooldown_until: float = 0.0

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def analyze_audio(self, buffer: bytes) -> VADState:
        now = self._clock()
        raw = await self._inner.analyze_audio(buffer)
        if now < self._cooldown_until:
            self._speaking_since = None
            return VADState.QUIET
        if raw in (VADState.SPEAKING, VADState.STOPPING):
            if self._speaking_since is None:
                self._speaking_since = now
            limit = self._get_limit()
            if limit > 0 and (now - self._speaking_since) >= limit:
                self._speaking_since = None
                self._cooldown_until = now + self._cooldown_secs
                logger.info("vad speech duration capped at {:.1f}s", limit)
                return VADState.QUIET
        elif raw == VADState.QUIET:
            self._speaking_since = None
        return raw
