"""Pipeline processors that turn frames into typed events sent through the transport."""

from __future__ import annotations

from typing import Any

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    ErrorFrame,
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    OutputTransportMessageFrame,
    TranscriptionFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from session_state import MediaState
from think_filter import ThinkFilter


class _Emitter(FrameProcessor):
    def __init__(self, state: MediaState) -> None:
        super().__init__()
        self._state = state

    async def _emit(self, kind: str, **fields: Any) -> None:
        # Sent downstream so it reaches the transport in order with the audio.
        await self.push_frame(
            OutputTransportMessageFrame(message=self._state.message(kind, **fields))
        )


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
        if isinstance(frame, TranscriptionFrame):
            text = frame.text.strip()
            if not text:
                return
            turn_id = self._state.new_turn()
            await self._emit("patient.transcript", eventId=f"{turn_id}:patient", turnId=turn_id, text=text)
            await self._emit("assistant.state", state="processing")
        await self.push_frame(frame, direction)


class AssistantBridge(_Emitter):
    """Streams deltas and one final message per turn; reasoning never reaches TTS or the client."""

    def __init__(self, state: MediaState) -> None:
        super().__init__(state)
        self._filter = ThinkFilter()
        self._text: list[str] = []

    def _reset(self) -> None:
        self._filter.reset()
        self._text.clear()

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        turn_id = self._state.current_turn_id
        if isinstance(frame, InterruptionFrame):
            self._reset()  # An interrupted answer produces no final message.
        elif isinstance(frame, LLMFullResponseStartFrame):
            self._reset()
        elif isinstance(frame, LLMTextFrame) and turn_id:
            clean = self._filter.feed(frame.text)
            if not clean:
                return
            self._text.append(clean)
            await self._emit("assistant.delta", turnId=turn_id, text=clean)
            frame = LLMTextFrame(clean)
        elif isinstance(frame, LLMFullResponseEndFrame) and turn_id:
            self._text.append(self._filter.flush())
            final = "".join(self._text).strip()
            self._reset()
            if final:
                await self._emit("assistant.final", eventId=f"{turn_id}:assistant", turnId=turn_id, text=final)
        await self.push_frame(frame, direction)


class PlaybackBridge(_Emitter):
    """After TTS: begin/end of each audio segment and the assistant speaking state."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        turn_id = self._state.current_turn_id
        if isinstance(frame, TTSStartedFrame) and turn_id:
            await self._emit("playback.begin", turnId=turn_id, utteranceId=self._state.new_utterance())
        elif isinstance(frame, TTSStoppedFrame) and turn_id and self._state.current_utterance:
            await self._emit("playback.end", turnId=turn_id, utteranceId=self._state.current_utterance)
        elif isinstance(frame, BotStartedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self._emit("assistant.state", state="speaking")
        elif isinstance(frame, BotStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self._emit("assistant.state", state="listening")
        await self.push_frame(frame, direction)
