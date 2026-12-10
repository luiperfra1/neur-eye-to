"""PCM16 LE mono on the wire (16 kHz in, 24 kHz out) plus typed JSON, through one writer."""

from __future__ import annotations

import json

from loguru import logger
from pipecat.frames.frames import (
    Frame,
    InputAudioRawFrame,
    InputTransportMessageFrame,
    InterruptionFrame,
    OutputAudioRawFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
)
from pipecat.serializers.base_serializer import FrameSerializer

from schemas import DrainedMessage
from session_state import MediaState

INPUT_RATE = 16000
MAX_INPUT_BYTES = 65536


class RawPCMSerializer(FrameSerializer):
    def __init__(self, state: MediaState) -> None:
        super().__init__()
        self._state = state

    async def serialize(self, frame: Frame) -> str | bytes | None:
        # Runs inside the single ordered writer: segment_open is only changed here, in wire order.
        state = self._state
        if isinstance(frame, OutputAudioRawFrame):
            # A chunk taken before an interruption must never reach the wire after its `clear`.
            return frame.audio if state.segment_open else None
        if isinstance(frame, (OutputTransportMessageFrame, OutputTransportMessageUrgentFrame)):
            kind = frame.message.get("type") if isinstance(frame.message, dict) else None
            if kind == "playback.begin":
                state.segment_open = True
            elif kind in {"playback.end", "playback.clear"}:
                state.segment_open = False
            return json.dumps(frame.message, ensure_ascii=False)
        if isinstance(frame, InterruptionFrame):
            utterance = state.current_utterance
            state.current_utterance = None
            state.segment_open = False
            state.drop_utterance(utterance)
            if state.speech is not None:
                state.speech.heard()  # the audio stops here: answering after it is not speaking over it
            fields = {"utteranceId": utterance} if utterance else {}
            return json.dumps(state.message("playback.clear", **fields))
        return None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if isinstance(data, bytes):
            if not data or len(data) % 2 or len(data) > MAX_INPUT_BYTES:
                logger.warning("rejected malformed PCM packet")
                return None
            return InputAudioRawFrame(audio=data, sample_rate=INPUT_RATE, num_channels=1)
        try:
            message = DrainedMessage.model_validate_json(data)
        except ValueError:
            logger.warning("rejected malformed control message")
            return None
        if message.generation != self._state.generation:
            return None  # A stale acknowledgement must not restart any timer.
        if not self._state.accept_drained(message.utteranceId):
            logger.warning("rejected playback.drained for an unknown or repeated utterance")
            return None
        return InputTransportMessageFrame(message=message.model_dump())
