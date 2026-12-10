"""Per-question listening: caps continuous speech and adapts the end-of-turn silence to the expected answer.

A closed question («del 0 al 5», «¿qué día es hoy?») gets a short silence and grace, so the reply comes sooner;
an open one keeps the long wait that lets a person pause mid-sentence without being cut off."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from loguru import logger
from pipecat.audio.vad.vad_analyzer import VADState
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy


class BoundedVADAnalyzer:
    """Wraps a Pipecat VADAnalyzer and forces a native QUIET transition when speech exceeds `get_limit()`.

    A brief cooldown after forcing QUIET lets `SpeechTimeoutUserTurnStopStrategy` finish transcribing
    and close the turn cleanly even when continuous ambient noise or background voices persist.

    With `get_stop_secs`, the silence that ends speech follows the active question. It only changes while the
    analyzer is quiet: `set_params` resets the VAD counters, which must never happen in the middle of speech.
    """

    def __init__(
        self,
        inner: Any,
        get_limit: Callable[[], float],
        *,
        get_stop_secs: Callable[[], float] | None = None,
        cooldown_secs: float = 1.6,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._inner = inner
        self._get_limit = get_limit
        self._get_stop_secs = get_stop_secs
        self._cooldown_secs = max(0.2, cooldown_secs)
        self._clock = clock
        self._speaking_since: float | None = None
        self._cooldown_until: float = 0.0
        self._last_raw: VADState = VADState.QUIET

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def _follow_stop_secs(self) -> None:
        if self._get_stop_secs is None or self._last_raw != VADState.QUIET:
            return
        if not getattr(self._inner, "sample_rate", 0):
            return  # parameters are derived from the sample rate, set when the pipeline starts
        params = self._inner.params
        wanted = self._get_stop_secs()
        if abs(params.stop_secs - wanted) < 1e-6:
            return
        self._inner.set_params(params.model_copy(update={"stop_secs": wanted}))
        logger.debug("vad stop_secs set to {:.2f}s", wanted)

    async def analyze_audio(self, buffer: bytes) -> VADState:
        self._follow_stop_secs()
        now = self._clock()
        raw = await self._inner.analyze_audio(buffer)
        self._last_raw = raw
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


class AdaptiveSpeechTimeoutUserTurnStopStrategy(SpeechTimeoutUserTurnStopStrategy):
    """The continuation grace (`user_speech_timeout`) is read each time the timer is armed, from the active question.

    Relies on pipecat 1.17's `_restart_user_speech_timer`, which arms the timer with `self._user_speech_timeout`
    after every VAD stop and every transcript; a test fails loudly if that hook disappears."""

    def __init__(self, *, get_timeout: Callable[[], float], **kwargs: Any) -> None:
        super().__init__(user_speech_timeout=get_timeout(), **kwargs)
        self._get_timeout = get_timeout

    async def _restart_user_speech_timer(self) -> None:
        self._user_speech_timeout = self._get_timeout()
        await super()._restart_user_speech_timer()
