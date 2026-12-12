"""Confirmed dialog of one evaluation, shared by REST text turns and the voice pipeline.

Nothing here awaits: every method is atomic with respect to the event loop, so a turn reservation,
a commit and a barrier change can never interleave halfway.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from session_state import MediaState

if TYPE_CHECKING:
    from speaker_voice import VoiceProfile


# What is known about how an assistant reply reached the person (generated text is not heard audio).
TEXT = "text"  # served as written text: nothing to confirm
UNCONFIRMED = "spoken-unconfirmed"  # voice reply, playback not confirmed (yet)
HEARD = "heard"  # the browser confirmed the whole audio was played
AUDIO_INTERRUPTED = "audio-interrupted"  # complete text, audio cut before the end
RESPONSE_INTERRUPTED = "response-interrupted"  # generation itself was cut: the text is partial

DELIVERY_NOTES = {
    UNCONFIRMED: "[Nota técnica: la reproducción de audio de esta respuesta aún no está confirmada.]",
    AUDIO_INTERRUPTED: "[Nota técnica: esta respuesta se generó completa, pero su audio se interrumpió; "
    "la persona puede no haberla oído entera.]",
    RESPONSE_INTERRUPTED: "[Nota técnica: respuesta interrumpida; el texto termina donde se cortó y no se completó.]",
}


@dataclass
class DialogTurn:
    turn_id: str
    user: str
    assistant: str
    delivery: str = UNCONFIRMED


@dataclass
class ActiveTurn:
    """The single turn being generated. The user text stays here until the whole pair is confirmed."""

    turn_id: str
    request_id: str
    generation: int
    user_text: str
    source: str  # "rest" (inference task owned by the manager) or "voice" (owned by the pipeline)
    task: asyncio.Task[str] | None = None
    cancelled: bool = False


@dataclass
class Replay:
    fingerprint: str
    result: dict[str, Any]


class Conversation:
    """Immutable system prompt + confirmed (user, assistant) pairs. Trimming drops whole old pairs."""

    def __init__(self, system: str, max_messages: int, delivery_notes: bool = False) -> None:
        # Technical delivery notes are a demonstration aid: they are never added outside simulation.
        self._notes = delivery_notes
        self._system = system
        self._max = max_messages
        self.turns: list[DialogTurn] = []

    @property
    def system(self) -> str:
        return self._system

    def view(self, candidate: str | None = None) -> list[dict[str, str]]:
        room = self._max - (1 if candidate is not None else 0)
        keep = max(1, room // 2)
        messages: list[dict[str, str]] = [{"role": "system", "content": self._system}]
        for turn in self.turns[-keep:]:
            messages.append({"role": "user", "content": turn.user})
            note = DELIVERY_NOTES.get(turn.delivery) if self._notes else None
            messages.append({"role": "assistant", "content": f"{turn.assistant}\n{note}" if note else turn.assistant})
        if candidate is not None:
            messages.append({"role": "user", "content": candidate})
        return messages

    def clear(self) -> None:
        self._system = ""
        self.turns.clear()


class Session:
    def __init__(
        self,
        evaluation_id: str,
        generation: int,
        system: str,
        max_messages: int,
        delivery_notes: bool = False,
        scripted: bool = False,
    ) -> None:
        self.scripted = scripted  # protocol mode: speech is chosen by Node, the model never replies freely
        self.evaluation_id = evaluation_id
        self.generation = generation
        self.conversation = Conversation(system, max_messages, delivery_notes)
        self.active: ActiveTurn | None = None
        self.turn_results: dict[str, Replay] = {}
        self.control_results: dict[str, Replay] = {}
        self.stopped = False
        self.paused = False
        self.media: MediaState | None = None
        # The patient's voiceprint for this session (SPEAKER_SEPARATION): memory only, dropped with the session.
        self.voice: VoiceProfile | None = None
        self.lock = asyncio.Lock()  # short state transitions only, never held while inferring
        self.control_lock = asyncio.Lock()  # serializes controls; turns never take it


MAX_REPLAYS = 32


def remember(store: dict[str, Replay], key: str, value: Replay) -> None:
    store[key] = value
    while len(store) > MAX_REPLAYS:
        store.pop(next(iter(store)))


class SessionContext:
    """Bounded handle given to the voice pipeline: no raw history, no manager."""

    def __init__(self, session: Session, generation: int) -> None:
        self._s = session
        self.generation = generation

    @property
    def alive(self) -> bool:
        s = self._s
        return not s.stopped and not s.paused and s.generation == self.generation

    @property
    def active_turn_id(self) -> str | None:
        return self._s.active.turn_id if self._s.active else None

    def begin_turn(self, turn_id: str, user_text: str) -> list[dict[str, str]] | None:
        """Reserve the single turn slot and return the context view; None when it is not available."""
        s = self._s
        if not self.alive:
            return None
        active = s.active
        if active is not None:
            if active.turn_id == turn_id and active.source == "voice":
                return s.conversation.view(active.user_text)  # text queued through the REST endpoint
            if active.source == "rest" or active.task is not None:
                return None
        s.active = ActiveTurn(turn_id, turn_id, s.generation, user_text, "voice")
        return s.conversation.view(user_text)

    def commit(self, turn_id: str, assistant_text: str, delivery: str = UNCONFIRMED) -> bool:
        s = self._s
        active = s.active
        if not self.alive or active is None or active.turn_id != turn_id or not assistant_text:
            return False
        s.conversation.turns.append(DialogTurn(turn_id, active.user_text, assistant_text, delivery))
        s.active = None
        return True

    def abandon(self, turn_id: str | None) -> None:
        active = self._s.active
        if turn_id and active and active.turn_id == turn_id and active.source == "voice":
            self._s.active = None

    def mark_heard(self, turn_id: str) -> None:
        self._set_delivery(turn_id, HEARD, only_from=UNCONFIRMED)

    def mark_interrupted(self, turn_id: str, delivery: str) -> None:
        self._set_delivery(turn_id, delivery, only_from=UNCONFIRMED)

    def _set_delivery(self, turn_id: str, delivery: str, only_from: str) -> None:
        for turn in reversed(self._s.conversation.turns):
            if turn.turn_id == turn_id:
                if turn.delivery == only_from:
                    turn.delivery = delivery
                return


@dataclass
class Tombstone:
    request_id: str
    generation: int
    action: str
    fingerprint: str
    ack: dict[str, Any]
    expires: float = field(default=0.0)
