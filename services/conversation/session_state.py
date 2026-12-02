"""Per-media-connection identity of turns and utterances. Holds no personal data."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Callable
from typing import Any


class MediaState:
    def __init__(self, evaluation_id: str, generation: int, connection_id: str = "") -> None:
        self.evaluation_id = evaluation_id
        self.generation = generation
        self.connection_id = connection_id
        self.current_turn_id: str | None = None
        self.current_utterance: str | None = None
        self.last_drained: str | None = None
        # Turn of each LLM response, captured when the response starts (not when audio plays).
        self.response_turns: deque[str] = deque(maxlen=8)
        self.utterance_turn: dict[str, str] = {}
        self._finished: dict[str, str] = {}  # finished utterance -> turn, awaiting its single drain
        self.segment_open = False  # owned by the single ordered writer
        self.on_heard: Callable[[str], None] | None = None
        self.ready = False  # set when the pipeline started and media.ready was queued
        self._clears: dict[str, asyncio.Event] = {}
        self._turns = 0
        self._utterances = 0

    def new_turn(self) -> str:
        self._turns += 1
        self.current_turn_id = f"{self.evaluation_id[:8]}-g{self.generation}-t{self._turns}"
        return self.current_turn_id

    def new_utterance(self, turn_id: str) -> str:
        self._utterances += 1
        self.current_utterance = f"u{self.generation}-{self._utterances}"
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
        if self.on_heard:
            self.on_heard(turn)
        return True

    def arm_clear(self, nonce: str) -> asyncio.Event:
        event = self._clears[nonce] = asyncio.Event()
        return event

    def confirm_clear(self, nonce: str) -> None:
        event = self._clears.pop(nonce, None)
        if event:
            event.set()

    def message(self, kind: str, **fields: Any) -> dict[str, Any]:
        return {"version": 1, "generation": self.generation, "type": kind, **fields}
