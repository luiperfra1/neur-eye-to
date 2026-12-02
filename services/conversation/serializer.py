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
        if isinstance(frame, OutputAudioRawFrame):
            return frame.audio
        if isinstance(frame, (OutputTransportMessageFrame, OutputTransportMessageUrgentFrame)):
            return json.dumps(frame.message, ensure_ascii=False)
        if isinstance(frame, InterruptionFrame):
            utterance = self._state.current_utterance
            self._state.current_utterance = None
            fields = {"utteranceId": utterance} if utterance else {}
            return json.dumps(self._state.message("playback.clear", **fields))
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
        self._state.last_drained = message.utteranceId
        return InputTransportMessageFrame(message=message.model_dump())
