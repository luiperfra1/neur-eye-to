"""WebSocket transport with ONE ordered writer for begin, binary audio, end and clear."""

from __future__ import annotations

import asyncio
from typing import Any

from pipecat.frames.frames import Frame, InterruptionFrame
from pipecat.transports.websocket.fastapi import (
    FastAPIWebsocketOutputTransport,
    FastAPIWebsocketParams,
    FastAPIWebsocketTransport,
)

from serializer import RawPCMSerializer
from session_state import MediaState


class _OrderedOutput(FastAPIWebsocketOutputTransport):
    """Pipecat writes audio from its audio task and `clear` from the frame task. Both go through this
    lock, so frames reach the socket in the order in which serialize() decided their meaning."""

    def __init__(self, *args: Any, state: MediaState, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._write_lock = asyncio.Lock()
        self._media_state = state

    async def _write_frame(self, frame: Frame) -> bool:
        async with self._write_lock:
            sent = await super()._write_frame(frame)
            nonce = getattr(frame, "nonce", "")
            if sent and nonce and isinstance(frame, InterruptionFrame):
                self._media_state.confirm_clear(nonce)
            return sent


class _OrderedTransport(FastAPIWebsocketTransport):
    def __init__(self, websocket: Any, params: FastAPIWebsocketParams, state: MediaState) -> None:
        super().__init__(websocket, params)
        self._output = _OrderedOutput(self, self._client, self._params, state=state, name=self._output_name)


def build_transport(websocket: Any, state: MediaState) -> FastAPIWebsocketTransport:
    return _OrderedTransport(
        websocket,
        FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            add_wav_header=False,
            serializer=RawPCMSerializer(state),
            audio_in_sample_rate=16000,
            audio_out_sample_rate=24000,
        ),
        state,
    )
