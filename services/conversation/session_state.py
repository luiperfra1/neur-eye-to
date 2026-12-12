"""Per-media-connection identity of turns and utterances. Holds no personal data."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections import deque
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from speaker_voice import VoiceProfile
    from speech_features import SpeechMeter


class MediaState:
    def __init__(self, evaluation_id: str, generation: int, connection_id: str = "") -> None:
        self.evaluation_id = evaluation_id
        self.generation = generation
        self.connection_id = connection_id
        self.current_turn_id: str | None = None
        # Logical input turn of the patient: opened at the first speech start, closed by its transcript or its empty end.
        self.input_turn_id: str | None = None
        self.current_utterance: str | None = None
        self.last_drained: str | None = None
        # Turn of each LLM response, captured when the response starts (not when audio plays).
        self.response_turns: deque[str] = deque(maxlen=8)
        self.utterance_turn: dict[str, str] = {}
        self._finished: dict[str, str] = {}  # finished utterance -> turn, awaiting its single drain
        self.segment_open = False  # owned by the single ordered writer
        self.on_heard: Callable[[str], None] | None = None
        self.cancelled = False  # set before any teardown so a half-built pipeline never starts
        self.closed = asyncio.Event()  # set when the media connection is fully released
        self.ready = False  # set when the pipeline started and media.ready was queued
        self._clears: dict[str, asyncio.Event] = {}
        # Turns whose text is final but whose audio the browser has not confirmed as fully played.
        self.audio_outstanding: dict[str, None] = {}
        # (turn id, stage, seq, epoch ms): identifiers and times only, never content.
        self.timings: deque[tuple[str, str, int, int]] = deque(maxlen=1024)
        # Registered by the assistant bridge: keeps the text produced so far before the turn is torn down.
        self.close_turn: Callable[[], None] | None = None
        # Protocol mode: a final transcript is reported to Node and never reaches the LLM.
        self.scripted = False
        # Dynamic max continuous speech duration (seconds) for the active protocol step (None uses default open cap).
        self.max_speech_secs: float | None = None
        # The active protocol question allows a quicker end of turn (closed, no recall); False keeps the long wait.
        self.quick_turn = False
        # Numeric measures of how the person speaks (SPEECH_FEATURES); None when disabled. Never audio.
        self.speech: SpeechMeter | None = None
        # The session's voiceprint (SPEAKER_SEPARATION), shared by its media connections; None when disabled.
        self.voice: VoiceProfile | None = None

    def record(self, turn_id: str, stage: str, seq: int = 0, at_ms: int | None = None) -> int:
        at = int(time.time() * 1000) if at_ms is None else at_ms
        self.timings.append((turn_id, stage, seq, at))
        return at

    def new_turn(self) -> str:
        self.current_turn_id = f"t-{uuid.uuid4().hex}"
        return self.current_turn_id

    def open_input_turn(self) -> str:
        """Starts of the same logical turn (VAD restarts inside the grace period) share one identity."""
        if self.input_turn_id is None:
            self.input_turn_id = f"i-{uuid.uuid4().hex}"
        return self.input_turn_id

    def close_input_turn(self) -> str | None:
        turn, self.input_turn_id = self.input_turn_id, None
        return turn

    def new_utterance(self, turn_id: str) -> str:
        self.current_utterance = f"u-{uuid.uuid4().hex}"
        self.utterance_turn[self.current_utterance] = turn_id
        if len(self.utterance_turn) > 32:
            self.utterance_turn.pop(next(iter(self.utterance_turn)))
        return self.current_utterance

    def finish_utterance(self, utterance_id: str) -> None:
        turn = self.utterance_turn.get(utterance_id)
        if turn is not None:
            self._finished[utterance_id] = turn
            if len(self._finished) > 32:
                self._finished.pop(next(iter(self._finished)))

    def drop_utterance(self, utterance_id: str | None) -> None:
        if utterance_id:
            self._finished.pop(utterance_id, None)

    def accept_drained(self, utterance_id: str) -> bool:
        """Valid once, and only for an utterance of this connection whose audio was fully produced."""
        turn = self._finished.pop(utterance_id, None)
        if turn is None:
            return False
        self.last_drained = utterance_id
        self.audio_outstanding.pop(turn, None)
        if self.speech is not None:
            self.speech.heard()  # the person has now heard the whole utterance

        if self.on_heard:
            self.on_heard(turn)
        return True

    def interrupt_audio(self) -> list[str]:
        """An interruption voids every pending drain and returns the turns whose audio was cut."""
        self._finished.clear()
        turns = list(self.audio_outstanding)
        self.audio_outstanding.clear()
        return turns

    def arm_clear(self, nonce: str) -> asyncio.Event:
        event = self._clears[nonce] = asyncio.Event()
        return event

    def confirm_clear(self, nonce: str) -> None:
        event = self._clears.pop(nonce, None)
        if event:
            event.set()

    def message(self, kind: str, **fields: Any) -> dict[str, Any]:
        return {"version": 1, "generation": self.generation, "type": kind, **fields}

    def speech_fields(self) -> dict[str, Any]:
        """`speech` and `speaker` for the event that closes the current logical turn: the numeric summary of the
        patient's segments and whose voice the turn was, when known."""
        summary, speaker = self.speech.take_turn() if self.speech is not None else (None, None)
        fields: dict[str, Any] = {"speech": summary} if summary else {}
        if speaker:
            fields["speaker"] = speaker
        return fields
