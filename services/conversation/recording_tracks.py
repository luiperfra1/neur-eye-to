"""Tracks cut from a session recording: the patient's voice, the rest of the room, the assistant.

The browser records one stereo file per voice activation: the microphone on the left, the assistant as it was
played on the right. Node keeps, beside it, where each speech segment lies in that file and whose voice it was
(speaker_voice.py). From both, this module renders one track at a time, on request, as 16 kHz mono 16-bit WAV:

- `assistant`: the right channel.
- `patient`: the left channel inside the spans Node sends (the patient's speech, uncertain and unjudged speech
  included), silent elsewhere.
- `other`: the left channel outside those spans: other voices and the sounds of the room.

Edges fade over 10 ms so a cut never clicks. Everything happens in memory for the one request; nothing is kept.
"""

from __future__ import annotations

import bisect
import io
import struct
from typing import Any, Literal

import numpy as np

RATE = 16000
FADE = int(0.010 * RATE)
MAX_INPUT_BYTES = 320 * 1024 * 1024  # a whole evaluation's recordings stay under 300 MB (Node's limit)

Track = Literal["patient", "other", "assistant"]


class TrackError(ValueError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def merge_spans(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Sorted, non-overlapping spans (in samples)."""
    out: list[tuple[int, int]] = []
    for start, end in sorted((s, e) for s, e in spans if e > s):
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


class _Gain:
    """Gain of the patient's spans over the recording, 1 inside, 0 outside, with short fades at the edges."""

    def __init__(self, spans: list[tuple[int, int]]) -> None:
        self.spans = merge_spans(spans)
        self.ends = [e for _, e in self.spans]

    def at(self, start: int, n: int) -> np.ndarray:
        gain = np.zeros(n, dtype=np.float32)
        t = np.arange(start, start + n, dtype=np.int64)
        i = bisect.bisect_right(self.ends, start)
        while i < len(self.spans) and self.spans[i][0] < start + n:
            s, e = self.spans[i]
            ramp = np.clip(np.minimum(t - s, e - t) / FADE, 0.0, 1.0).astype(np.float32)
            np.maximum(gain, ramp, out=gain)
            i += 1
        return gain


def _wav(samples: bytes, rate: int = RATE) -> bytes:
    header = b"RIFF" + struct.pack("<I", 36 + len(samples)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
    header += b"data" + struct.pack("<I", len(samples))
    return header + samples


def render_track(data: bytes, track: Track, patient_ms: list[tuple[int, int]]) -> bytes:
    """WAV bytes of one track of the recording `data` (WebM/Opus, MP4/AAC or Ogg/Opus)."""
    import av

    gain = _Gain([(int(s * RATE / 1000), int(e * RATE / 1000)) for s, e in patient_ms])
    out = io.BytesIO()
    try:
        container = av.open(io.BytesIO(data), mode="r")
    except Exception:
        raise TrackError("UNREADABLE") from None
    with container:
        streams = container.streams.audio
        if not streams:
            raise TrackError("NO_AUDIO")
        stream = streams[0]
        channels = stream.codec_context.channels or 0
        if track == "assistant" and channels < 2:
            raise TrackError("MONO_RECORDING")  # nothing on a right channel to give
        resampler: Any = av.AudioResampler(format="s16p", layout="stereo" if channels >= 2 else "mono", rate=RATE)
        position = 0

        def take(frames: list[Any]) -> None:
            nonlocal position
            for frame in frames:
                planes = frame.to_ndarray()  # (channels, samples) int16
                n = planes.shape[1]
                if track == "assistant":
                    pcm = planes[1]
                else:
                    g = gain.at(position, n)
                    if track == "other":
                        g = 1.0 - g
                    pcm = np.clip(np.rint(planes[0].astype(np.float32) * g), -32768, 32767).astype(np.int16)
                out.write(pcm.astype("<i2").tobytes())
                position += n

        try:
            for packet in container.demux(stream):
                for frame in packet.decode():
                    take(resampler.resample(frame))
            take(resampler.resample(None))
        except TrackError:
            raise
        except Exception:
            # A recording cut short (closed tab) ends mid-packet: what was decoded is kept.
            if position == 0:
                raise TrackError("UNREADABLE") from None
    return _wav(out.getvalue())


def parse_request(body: bytes) -> tuple[dict[str, Any], bytes]:
    """The body Node sends: a 4-byte big-endian length, that many bytes of JSON, then the recording file."""
    if len(body) < 4:
        raise TrackError("BAD_REQUEST")
    size = struct.unpack(">I", body[:4])[0]
    if size > len(body) - 4 or size > 4 * 1024 * 1024:
        raise TrackError("BAD_REQUEST")
    import json

    try:
        meta = json.loads(body[4 : 4 + size])
    except ValueError:
        raise TrackError("BAD_REQUEST") from None
    if not isinstance(meta, dict):
        raise TrackError("BAD_REQUEST")
    return meta, body[4 + size :]
