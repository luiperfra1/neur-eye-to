"""Per-media-connection identity of turns and utterances. Holds no personal data."""

from __future__ import annotations

from typing import Any


class MediaState:
    def __init__(self, evaluation_id: str, generation: int) -> None:
        self.evaluation_id = evaluation_id
        self.generation = generation
        self.current_turn_id: str | None = None
        self.current_utterance: str | None = None
        self.last_drained: str | None = None
        self._turns = 0
        self._utterances = 0

    def new_turn(self) -> str:
        self._turns += 1
        self.current_turn_id = f"{self.evaluation_id[:8]}-g{self.generation}-t{self._turns}"
        return self.current_turn_id

    def new_utterance(self) -> str:
        self._utterances += 1
        self.current_utterance = f"u{self.generation}-{self._utterances}"
        return self.current_utterance

    def message(self, kind: str, **fields: Any) -> dict[str, Any]:
        return {"version": 1, "generation": self.generation, "type": kind, **fields}
