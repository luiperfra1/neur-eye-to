"""How the person speaks, not what they say: acoustic measures of each speech segment, in memory only.

The segment's audio is read once, measured and dropped with the segment; only numbers leave this module,
and only per logical turn (`SpeechMeter.take`). Nothing here keeps samples, spectra or pitch contours.

Methods (sources and limits in docs/speech-indicators.md):
- Speech/silence by frame level (25 ms window, 10 ms hop) against the segment's own noise floor, which the
  VAD segment always contains (pre-speech buffer and the closing silence).
- Pauses: silent stretches of at least 250 ms between the first and the last speech of the segment; between
  segments of the same turn, the gap measured from the VAD stop times.
- F0 by YIN (de Cheveigné & Kawahara 2002), 60–400 Hz; its variability in semitones (monotony of pitch).
- Harmonics-to-noise ratio from the normalised autocorrelation at the period (Boersma 1993).
- Intensity variability: standard deviation of the frame level (dB) over speech frames.
"""

from __future__ import annotations

import math
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import numpy as np

SR = 16000
HOP = 160  # 10 ms
WIN = 400  # 25 ms
PAUSE_MIN_S = 0.25
LONG_PAUSE_S = 2.0
GAP_FILL_S = 0.10  # shorter silences (stop closures, weak consonants) belong to the speech
MIN_RUN_S = 0.06  # shorter bursts (clicks, bumps) are not speech
F0_MIN, F0_MAX = 60.0, 400.0
YIN_WIN = 640  # 40 ms: at least two periods of the lowest F0
TAU_MIN = int(SR / F0_MAX)
TAU_MAX = int(math.ceil(SR / F0_MIN))
YIN_THRESHOLD = 0.15
YIN_VOICED = 0.30
OCTAVE_GUARD_ST = 9.0  # frames this far from the segment median are octave errors, not intonation
DIGITAL_SILENCE_DB = -90.0
MAX_LATENCY_S = 30.0


@dataclass(frozen=True)
class SegmentMeasure:
    """One VAD segment reduced to numbers. Times in seconds, levels in dB."""

    duration_s: float  # real audio (without the synthetic trailing pad)
    lead_s: float  # from the segment start to the first speech
    tail_s: float  # from the last speech to the end of the real audio
    span_s: float  # first to last speech
    articulation_s: float  # span minus pauses
    pause_count: int
    pause_total_s: float
    pause_max_s: float
    long_pauses: int
    snr_db: float
    f0_frames: int
    f0_sum: float  # semitones re 100 Hz, after octave cleanup
    f0_sumsq: float
    hnr_sum: float  # dB over the voiced frames
    level_frames: int
    level_sum: float
    level_sumsq: float


def _runs(mask: np.ndarray) -> list[tuple[bool, int, int]]:
    """(value, start, end) of each run of equal values; end is exclusive."""
    if not len(mask):
        return []
    edges = np.flatnonzero(np.diff(mask.astype(np.int8))) + 1
    starts = np.concatenate(([0], edges))
    ends = np.concatenate((edges, [len(mask)]))
    return [(bool(mask[s]), int(s), int(e)) for s, e in zip(starts, ends, strict=True)]


def _smooth(mask: np.ndarray) -> np.ndarray:
    out = mask.copy()
    fill, keep = round(GAP_FILL_S * SR / HOP), round(MIN_RUN_S * SR / HOP)
    runs = _runs(out)
    for i, (value, s, e) in enumerate(runs):
        if not value and 0 < i < len(runs) - 1 and e - s < fill:
            out[s:e] = True
    for value, s, e in _runs(out):
        if value and e - s < keep:
            out[s:e] = False
    return out


def _yin(x: np.ndarray, starts: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """F0 (Hz, NaN when unvoiced) and HNR (dB) of the frames beginning at `starts`."""
    length = YIN_WIN + TAU_MAX + 1
    frames = x[starts[:, None] + np.arange(length)[None, :]].astype(np.float64)
    head = frames[:, :YIN_WIN]
    nfft = 1 << int(math.ceil(math.log2(length + YIN_WIN)))
    r = np.fft.irfft(np.conj(np.fft.rfft(head, nfft)) * np.fft.rfft(frames, nfft), nfft)[:, : TAU_MAX + 1]
    cs = np.concatenate((np.zeros((len(frames), 1)), np.cumsum(frames * frames, axis=1)), axis=1)
    taus = np.arange(TAU_MAX + 1)
    e1 = cs[:, YIN_WIN]
    e2 = cs[:, YIN_WIN + taus] - cs[:, taus]
    d = np.maximum(e1[:, None] + e2 - 2.0 * r, 0.0)
    cmnd = np.ones_like(d)
    cmnd[:, 1:] = d[:, 1:] * taus[1:] / np.maximum(np.cumsum(d[:, 1:], axis=1), 1e-12)
    f0 = np.full(len(frames), np.nan)
    hnr = np.full(len(frames), np.nan)
    for i in range(len(frames)):
        row = cmnd[i]
        below = np.flatnonzero(row[TAU_MIN:TAU_MAX] < YIN_THRESHOLD)
        if len(below):
            tau = TAU_MIN + int(below[0])
            while tau + 1 < TAU_MAX and row[tau + 1] < row[tau]:
                tau += 1
        else:
            tau = TAU_MIN + int(np.argmin(row[TAU_MIN:TAU_MAX]))
        if row[tau] > YIN_VOICED:
            continue
        a, b, c = row[tau - 1], row[tau], row[tau + 1]
        den = a - 2 * b + c
        shift = 0.5 * (a - c) / den if abs(den) > 1e-12 else 0.0
        f0[i] = SR / (tau + max(-0.5, min(0.5, shift)))
        rn = r[i, tau] / math.sqrt(max(e1[i] * e2[i, tau], 1e-20))
        rn = min(max(rn, 1e-6), 1 - 1e-6)
        hnr[i] = 10 * math.log10(rn / (1 - rn))
    return f0, hnr


def analyze_segment(audio: np.ndarray, *, pad_s: float = 0.0) -> SegmentMeasure | None:
    """Measures of one segment (float samples in [-1, 1] at 16 kHz). None when it holds no speech."""
    pad = int(round(pad_s * SR))
    x = np.asarray(audio[: len(audio) - pad] if pad else audio, dtype=np.float64)
    if len(x) < WIN + HOP:
        return None
    windows = np.lib.stride_tricks.sliding_window_view(x, WIN)[::HOP]
    db = 10 * np.log10(np.mean(windows * windows, axis=1) + 1e-12)
    live = db > DIGITAL_SILENCE_DB
    if live.sum() < 10:
        return None
    floor = float(np.percentile(db[live], 10))
    top = float(np.percentile(db[live], 95))
    snr = top - floor
    mask = _smooth(live & (db > floor + max(6.0, 0.3 * snr)))
    speech = np.flatnonzero(mask)
    if not len(speech):
        return None
    first, last = int(speech[0]), int(speech[-1])
    hop_s = HOP / SR
    onset = first * hop_s
    offset = min(len(x) / SR, (last * HOP + WIN) / SR)
    pauses = [
        (e - s) * hop_s
        for value, s, e in _runs(mask[first : last + 1])
        if not value and (e - s) * hop_s >= PAUSE_MIN_S
    ]
    span = offset - onset
    paused = float(sum(pauses))

    levels = db[mask]
    starts = np.flatnonzero(mask) * HOP
    starts = starts[starts + YIN_WIN + TAU_MAX + 1 <= len(x)]
    f0, hnr = _yin(x, starts) if len(starts) else (np.array([]), np.array([]))
    voiced = ~np.isnan(f0)
    # Isolated voiced frames are more often noise than voice: keep runs of three frames or more.
    for value, s, e in _runs(voiced):
        if value and e - s < 3:
            voiced[s:e] = False
    st = 12 * np.log2(f0[voiced] / 100.0)
    hv = hnr[voiced]
    if len(st):
        keep = np.abs(st - np.median(st)) <= OCTAVE_GUARD_ST
        st, hv = st[keep], hv[keep]
    return SegmentMeasure(
        duration_s=len(x) / SR,
        lead_s=onset,
        tail_s=max(0.0, len(x) / SR - offset),
        span_s=span,
        articulation_s=max(0.0, span - paused),
        pause_count=len(pauses),
        pause_total_s=paused,
        pause_max_s=max(pauses, default=0.0),
        long_pauses=sum(1 for p in pauses if p >= LONG_PAUSE_S),
        snr_db=snr,
        f0_frames=int(len(st)),
        f0_sum=float(st.sum()),
        f0_sumsq=float((st * st).sum()),
        hnr_sum=float(hv.sum()),
        level_frames=int(len(levels)),
        level_sum=float(levels.sum()),
        level_sumsq=float((levels * levels).sum()),
    )


def _sd(n: int, total: float, sumsq: float) -> float | None:
    if n < 2:
        return None
    return math.sqrt(max(0.0, (sumsq - total * total / n) / (n - 1)))


@dataclass
class _Segment:
    measure: SegmentMeasure | None
    stop_at: float | None
    transcribed: bool
    logprobs: list[float] = field(default_factory=list)


class SpeechMeter:
    """Collects the segments of the current logical turn and reduces them to one numeric summary.

    It also keeps when the assistant's audio began and when the browser confirmed it was heard, so the
    time the person took to start answering can be measured. Holds numbers and clock readings only."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._segments: list[_Segment] = []
        self._events: deque[tuple[str, float]] = deque(maxlen=32)

    def began(self) -> None:
        self._events.append(("begin", self._clock()))

    def heard(self) -> None:
        self._events.append(("heard", self._clock()))

    def add(
        self,
        measure: SegmentMeasure | None,
        *,
        stop_at: float | None,
        transcribed: bool,
        logprobs: list[float] | None = None,
    ) -> None:
        self._segments.append(_Segment(measure, stop_at, transcribed, list(logprobs or [])))
        if len(self._segments) > 64:
            self._segments.pop(0)

    def _latency(self, onset: float | None) -> tuple[float | None, bool]:
        if onset is None:
            return None, False
        last = None
        for kind, at in self._events:
            if at <= onset:
                last = (kind, at)
        if last is None:
            return None, False
        kind, at = last
        if kind == "begin":
            return None, True  # the person began while the assistant was still speaking
        gap = onset - at
        return (gap if 0 <= gap <= MAX_LATENCY_S else None), False

    def take(self) -> dict[str, Any] | None:
        """Summary of the turn (numbers only) and a clean slate for the next one."""
        segments, self._segments = self._segments, []
        if not segments:
            return None
        voiced = [s for s in segments if s.measure is not None]
        span = sum(s.measure.span_s for s in voiced if s.measure)
        articulation = sum(s.measure.articulation_s for s in voiced if s.measure)
        longest = [s.measure.pause_max_s for s in voiced if s.measure and s.measure.pause_count]
        count = sum(s.measure.pause_count for s in voiced if s.measure)
        total = sum(s.measure.pause_total_s for s in voiced if s.measure)
        long_pauses = sum(s.measure.long_pauses for s in voiced if s.measure)
        # Gaps between segments of the same turn, placed on one clock by each segment's VAD stop time.
        timed = [s for s in voiced if s.stop_at is not None]
        for a, b in zip(timed, timed[1:], strict=False):
            assert a.measure and b.measure and a.stop_at is not None and b.stop_at is not None
            end_a = a.stop_at - a.measure.tail_s
            start_b = b.stop_at - b.measure.duration_s + b.measure.lead_s
            gap = start_b - end_a
            if PAUSE_MIN_S <= gap <= 60:
                count += 1
                total += gap
                span += gap
                longest.append(gap)
                long_pauses += gap >= LONG_PAUSE_S
        onset = None
        if voiced and voiced[0].stop_at is not None and voiced[0].measure:
            m = voiced[0].measure
            onset = voiced[0].stop_at - m.duration_s + m.lead_s
        latency, overlap = self._latency(onset)

        f0_n = sum(s.measure.f0_frames for s in voiced if s.measure)
        f0_sum = sum(s.measure.f0_sum for s in voiced if s.measure)
        f0_sq = sum(s.measure.f0_sumsq for s in voiced if s.measure)
        lv_n = sum(s.measure.level_frames for s in voiced if s.measure)
        lv_sum = sum(s.measure.level_sum for s in voiced if s.measure)
        lv_sq = sum(s.measure.level_sumsq for s in voiced if s.measure)
        hnr = sum(s.measure.hnr_sum for s in voiced if s.measure)
        snrs = [s.measure.snr_db for s in voiced if s.measure]
        logprobs = [p for s in segments if s.transcribed for p in s.logprobs]
        f0_sd = _sd(f0_n, f0_sum, f0_sq)
        level_sd = _sd(lv_n, lv_sum, lv_sq)

        def r(value: float | None, digits: int = 2) -> float | None:
            return None if value is None or not math.isfinite(value) else round(value, digits)

        return {
            "v": 1,
            "segments": len(segments),
            "voicedSegments": len(voiced),
            "transcribedSegments": sum(1 for s in segments if s.transcribed),
            "speechMs": round(span * 1000),
            "articulationMs": round(articulation * 1000),
            "pauses": int(count),
            "pauseMs": round(total * 1000),
            "pauseMaxMs": round(max(longest, default=0.0) * 1000),
            "longPauses": int(long_pauses),
            "latencyMs": None if latency is None else round(latency * 1000),
            "overlap": overlap,
            "f0Frames": int(f0_n),
            "f0SdSt": r(f0_sd),
            "hnrDb": r(hnr / f0_n) if f0_n else None,
            "levelFrames": int(lv_n),
            "levelSdDb": r(level_sd),
            "snrDb": r(min(snrs), 1) if snrs else None,
            "asrLogprob": r(sum(logprobs) / len(logprobs), 3) if logprobs else None,
        }
