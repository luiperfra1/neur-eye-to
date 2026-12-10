"""Pipeline processors that turn frames into typed events sent through the transport."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    DataFrame,
    ErrorFrame,
    Frame,
    InterruptionFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
    TranscriptionFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
    UserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from context import AUDIO_INTERRUPTED, RESPONSE_INTERRUPTED, SessionContext
from session_state import MediaState
from think_filter import ThinkFilter


@dataclass
class TextTurnFrame(DataFrame):
    """Written patient input accepted over REST while the media channel is open."""

    text: str = ""
    turn_id: str = ""


@dataclass
class ControlInterruptionFrame(InterruptionFrame):
    """Interruption requested by `interrupt-output`; the writer confirms it by nonce once `clear` is sent."""

    nonce: str = field(default="")


class _Emitter(FrameProcessor):
    def __init__(self, state: MediaState) -> None:
        super().__init__()
        self._state = state

    async def _emit(self, kind: str, **fields: Any) -> None:
        # Sent downstream so it reaches the transport in order with the audio.
        await self.push_frame(OutputTransportMessageFrame(message=self._state.message(kind, **fields)))

    async def _emit_now(self, kind: str, **fields: Any) -> None:
        """Text-side events: urgent frames skip the TTS and audio queues, so they never wait for
        synthesis or playback. Audio events (begin/audio/end) keep the ordered, non-urgent path."""
        await self.push_frame(OutputTransportMessageUrgentFrame(message=self._state.message(kind, **fields)))


class ErrorBridge(_Emitter):
    """Placed first: sees errors travelling upstream from STT/LLM/TTS and reports a bare code."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, ErrorFrame) and direction == FrameDirection.UPSTREAM:
            # The message may contain remote text: only a technical code leaves the service.
            await self._emit("service.error", code="PIPELINE_ERROR")
        await self.push_frame(frame, direction)


class PatientTranscriptBridge(_Emitter):
    """Final STT transcript. An empty or unintelligible result is dropped, never invented."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, UserStartedSpeakingFrame):
            # Lets Node bind the transcript to the step active when the person began to speak.
            await self._emit_now("patient.speech_started", inputTurnId=self._state.open_input_turn())
        if isinstance(frame, VADUserStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            # The voice activity ended: Node starts its technical wait for the transcript of this logical turn.
            # Only the upstream copy is used, and nothing is opened here: a stop with no open turn says nothing.
            turn = self._state.input_turn_id
            if turn:
                await self._emit_now("patient.speech_stopped", inputTurnId=turn)
        if isinstance(frame, TranscriptionFrame):
            text = frame.text.strip()
            if not text:
                return
            if self._state.scripted:
                # Protocol mode: the aggregator joins the segments of one logical turn; LogicalTurnGate emits it once.
                await self.push_frame(frame, direction)
                return
            turn_id = self._state.new_turn()
            input_turn = self._state.close_input_turn() or turn_id
            await self._emit(
                "patient.transcript",
                eventId=f"{turn_id}:patient",
                turnId=turn_id,
                inputTurnId=input_turn,
                text=text,
                **self._state.speech_fields(),
            )
            if self._state.scripted:
                return  # Node's protocol engine decides what is said next; no free LLM reply
            await self._emit("assistant.state", state="processing")
        await self.push_frame(frame, direction)


class LogicalTurnGate(_Emitter):
    """Protocol mode only, placed after the user aggregator. One aggregated transcript per logical
    turn goes to Node; the context frame never reaches the free LLM. A turn that closes with no
    transcript is reported as empty so waiting resumes without inventing an answer."""

    def __init__(self, state: MediaState, *, allow_barge_in: bool = False) -> None:
        super().__init__(state)
        self._allow_barge_in = allow_barge_in

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        # Never let non-control VAD/STT interruptions cut off Marta mid-question when barge-in is disabled.
        if (
            self._state.scripted
            and not self._allow_barge_in
            and isinstance(frame, InterruptionFrame)
            and not isinstance(frame, ControlInterruptionFrame)
        ):
            return
        if self._state.scripted and isinstance(frame, LLMContextFrame) and direction == FrameDirection.DOWNSTREAM:
            text = _last_user_text(frame.context)
            if text:
                turn_id = self._state.new_turn()
                input_turn = self._state.close_input_turn() or turn_id
                await self._emit(
                    "patient.transcript",
                    eventId=f"{turn_id}:patient",
                    turnId=turn_id,
                    inputTurnId=input_turn,
                    text=text,
                    **self._state.speech_fields(),
                )
            return
        await self.push_frame(frame, direction)

    async def turn_closed(self, text: str | None) -> None:
        if self._state.scripted and not (text or "").strip():
            turn = self._state.close_input_turn()
            if not turn:
                self._state.speech_fields()  # no turn to report: what was measured is not carried into the next one
            if turn:
                # Voice that could not be transcribed still says something about how the person speaks.
                await self._emit_now("patient.turn_empty", inputTurnId=turn, **self._state.speech_fields())


def _last_user_text(context: LLMContext) -> str:
    for message in reversed(context.messages):
        if isinstance(message, dict) and message.get("role") == "user":
            content = message.get("content")
            if isinstance(content, str):
                return content.strip()
            if isinstance(content, list):
                return " ".join(p.get("text", "") for p in content if isinstance(p, dict)).strip()
    return ""


class ContextSync(_Emitter):
    """Makes the Pipecat context a view of the confirmed conversation owned by the SessionManager.

    Voice turns (from the user aggregator) and written turns (TextTurnFrame) both go through the
    same reservation, so there is a single generator and the history is never copied away."""

    def __init__(self, state: MediaState, context: SessionContext) -> None:
        super().__init__(state)
        self._context = context

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, TextTurnFrame):
            await self._run(frame.turn_id, frame.text, None)
        elif isinstance(frame, LLMContextFrame) and direction == FrameDirection.DOWNSTREAM:
            await self._run(self._state.current_turn_id or "", _last_user_text(frame.context), frame)
        else:
            await self.push_frame(frame, direction)

    async def _run(self, turn_id: str, text: str, frame: LLMContextFrame | None) -> None:
        messages = self._context.begin_turn(turn_id, text) if turn_id and text else None
        if messages is None:
            await self._emit("service.error", code="TURN_CONFLICT")
            return
        if frame is None:
            frame = LLMContextFrame(LLMContext(messages))
        else:
            frame.context.set_messages(messages)
        await self.push_frame(frame)


class AssistantBridge(_Emitter):
    """Streams deltas and confirms one message per turn; reasoning never reaches TTS or the client.

    The turn id is captured when the response starts, so a later STT result cannot re-label it.
    Everything the browser reads as text leaves through `_emit_now`, independent of the TTS queue."""

    def __init__(self, state: MediaState, context: SessionContext) -> None:
        super().__init__(state)
        self._context = context
        self._filter = ThinkFilter()
        self._text: list[str] = []
        self._turn: str | None = None
        self._seq = 0
        state.close_turn = self.close_turn

    def close_turn(self) -> None:
        """Idempotent, synchronous: keep the text produced so far and how it was delivered.

        Called by the manager BEFORE a pause/detach changes the generation, because after that the
        context no longer accepts commits. Late tokens find no turn and are dropped."""
        turn, partial = self._turn, "".join(self._text).strip()
        if turn and partial and turn == self._context.active_turn_id:
            self._context.commit(turn, partial, RESPONSE_INTERRUPTED)
        elif turn:
            self._context.abandon(turn)
        self._reset()
        for earlier in self._state.interrupt_audio():
            self._context.mark_interrupted(earlier, AUDIO_INTERRUPTED)

    def _reset(self) -> None:
        self._filter.reset()
        self._text.clear()
        self._turn = None
        self._seq = 0

    def _current(self) -> bool:
        # A response whose turn is no longer the active one (cancelled, superseded) can never grow.
        return self._turn is not None and self._turn == self._context.active_turn_id

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        received = int(time.time() * 1000)
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            await self._interrupted()
            await self.push_frame(frame, direction)
            return
        if isinstance(frame, LLMFullResponseStartFrame):
            self._reset()
            self._turn = self._context.active_turn_id
            if self._turn:
                self._state.response_turns.append(self._turn)
        elif isinstance(frame, LLMTextFrame) and direction == FrameDirection.DOWNSTREAM:
            if not self._current():
                return
            clean = self._filter.feed(frame.text)
            if not clean:
                return
            assert self._turn is not None
            self._text.append(clean)
            self._seq += 1
            self._state.record(self._turn, "llm_token", self._seq, received)
            emitted = self._state.record(self._turn, "delta_emit", self._seq)
            await self._emit_now(
                "assistant.delta", turnId=self._turn, text=clean, deltaSeq=self._seq, tokenAt=received, emitAt=emitted
            )
            frame = LLMTextFrame(clean)
        elif isinstance(frame, LLMFullResponseEndFrame) and self._turn:
            current = self._current()
            self._text.append(self._filter.flush())
            final = "".join(self._text).strip()
            turn = self._turn
            self._reset()
            if current and final and self._context.commit(turn, final):
                self._state.audio_outstanding[turn] = None
                self._state.record(turn, "final_emit")
                await self._emit_now("assistant.final", eventId=f"{turn}:assistant", turnId=turn, text=final)
            else:
                self._context.abandon(turn)
        await self.push_frame(frame, direction)

    async def _interrupted(self) -> None:
        """Keep what was generated, say which part was cut, and void every pending playback drain."""
        pending = self._context.active_turn_id
        turn, partial = self._turn, "".join(self._text).strip()
        self._state.response_turns.clear()
        if turn and partial and turn == pending:
            # Only the text actually produced is kept: nothing is completed on the model's behalf.
            if self._context.commit(turn, partial, RESPONSE_INTERRUPTED):
                await self._emit_now("assistant.interrupted", turnId=turn, textComplete=False)
        else:
            self._context.abandon(pending)
        self._reset()
        cut = self._state.interrupt_audio()
        for earlier in cut:
            self._context.mark_interrupted(earlier, AUDIO_INTERRUPTED)
            await self._emit_now("assistant.interrupted", turnId=earlier, textComplete=True)
        if pending:
            await self._emit_now("assistant.state", state="listening")


class PlaybackBridge(_Emitter):
    """After TTS: begin/end of each audio segment and the assistant speaking state.

    Pipecat's TTS opens one audio context (one TTSStartedFrame/TTSStoppedFrame pair) per LLM response
    and may synthesize several sentences inside it, so there is exactly one begin/end per response."""

    def __init__(self, state: MediaState) -> None:
        super().__init__(state)
        self._utterance: str | None = None
        self._turn: str | None = None

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            self._utterance = self._turn = None
        elif isinstance(frame, TTSStartedFrame) and self._state.response_turns:
            self._turn = self._state.response_turns[0]
            self._utterance = self._state.new_utterance(self._turn)
            if self._state.speech is not None:
                self._state.speech.began()
            await self._emit("playback.begin", turnId=self._turn, utteranceId=self._utterance)
        elif isinstance(frame, TTSStoppedFrame):
            # The frame goes first: the transport flushes its partially filled chunk when it sees it,
            # so `end` queued afterwards can never overtake the last audio chunk.
            await self.push_frame(frame, direction)
            if self._utterance and self._turn:
                self._state.finish_utterance(self._utterance)
                await self._emit("playback.end", turnId=self._turn, utteranceId=self._utterance)
                if self._state.response_turns:
                    self._state.response_turns.popleft()
            self._utterance = self._turn = None
            return
        elif isinstance(frame, BotStartedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self._emit("assistant.state", state="speaking")
        elif isinstance(frame, BotStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self._emit("assistant.state", state="listening")
        await self.push_frame(frame, direction)
