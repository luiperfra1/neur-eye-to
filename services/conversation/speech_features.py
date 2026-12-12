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
- Syllable nuclei: voiced peaks of the smoothed level with a dip of at least 2 dB on each side and within 25 dB
  of the loudest frame (de Jong & Wempe 2009). Gives a rate that does not depend on what the recognizer understood.
- Envelope modulation spectrum (Liss et al. 2010): spectrum of the level envelope over the speech span, split
  into slow (0.5–3 Hz), syllabic (3–6 Hz) and fast (6–10 Hz) modulation. Dysarthric speech moves energy out of
  the syllabic band into the slow one.
- Repetitions of a sound, syllable or short word (stuttering-like iterations, palilalia; Benke et al. 2000): the
  spectral envelope (MFCC after removing each band's noise floor) compared with itself one period later, for
  periods of 0.12–0.8 s. A unit said three times in a row looks like itself over two whole periods while it
  changes inside (consonant → vowel); the recognizer tends to clean these iterations out of the text.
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
NUCLEUS_DIP_DB = 2.0
NUCLEUS_RANGE_DB = 25.0
EMS_MIN_S = 1.0  # shorter spans do not resolve the slow band
EMS_BANDS = ((0.5, 3.0), (3.0, 6.0), (6.0, 10.0))
REPEAT_PERIODS = range(12, 81)  # frames: 0.12–0.8 s per repeated unit
REPEAT_RATIO = 0.65  # distance one period later / the segment's typical distance (provisional, see docs)
REPEAT_CONTRAST = 1.6  # half a period later it must look this much less alike: the unit changes inside
REPEAT_MAX_FRAMES = 3000  # 30 s: longer segments are not searched (time bound)
MEL_BANDS, CEPSTRA, NFFT = 26, 12, 512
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
    nuclei: int = 0
    ems_s: float = 0.0  # speech span that entered the modulation spectrum
    ems: tuple[float, float, float] = (0.0, 0.0, 0.0)  # band shares times ems_s, so turns add up by duration
    repeats: int = 0  # places where a sound, syllable or short word was said three times or more in a row
    repeat_s: float = 0.0  # how long those stretches last together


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


def speech_mask(audio: np.ndarray) -> np.ndarray:
    """Speech frames (10 ms hop) of a segment, judged as `analyze_segment` does: frame level against the segment's
    own noise floor. All False when the segment holds no speech."""
    x = np.asarray(audio, dtype=np.float64)
    if len(x) < WIN + HOP:
        return np.zeros(0, dtype=bool)
    windows = np.lib.stride_tricks.sliding_window_view(x, WIN)[::HOP]
    db = 10 * np.log10(np.mean(windows * windows, axis=1) + 1e-12)
    live = db > DIGITAL_SILENCE_DB
    if live.sum() < 10:
        return np.zeros(len(db), dtype=bool)
    floor = float(np.percentile(db[live], 10))
    snr = float(np.percentile(db[live], 95)) - floor
    return _smooth(live & (db > floor + max(6.0, 0.3 * snr)))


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


def _nuclei(db: np.ndarray, mask: np.ndarray, voiced_frames: np.ndarray) -> int:
    """Syllable nuclei: voiced local maxima of the level, with a dip of NUCLEUS_DIP_DB before and after."""
    if mask.sum() < 3:
        return 0
    level = np.convolve(db, np.ones(3) / 3, mode="same")
    floor = float(level[mask].max()) - NUCLEUS_RANGE_DB
    peaks = [
        i
        for i in range(1, len(level) - 1)
        if mask[i] and voiced_frames[i] and level[i] >= level[i - 1] and level[i] > level[i + 1] and level[i] > floor
    ]
    kept: list[int] = []
    for i in peaks:
        if kept and level[kept[-1] : i + 1].min() > min(level[kept[-1]], level[i]) - NUCLEUS_DIP_DB:
            # No real dip between the two: one nucleus, the louder peak.
            if level[i] > level[kept[-1]]:
                kept[-1] = i
            continue
        kept.append(i)
    return len(kept)


def _ems(db: np.ndarray, first: int, last: int) -> tuple[float, float, float] | None:
    """Shares of the envelope modulation energy in the slow, syllabic and fast bands over the speech span."""
    rate = SR / HOP
    if (last - first + 1) / rate < EMS_MIN_S:
        return None
    env = 10 ** (db[first : last + 1] / 20)
    env = (env - env.mean()) * np.hanning(len(env))
    n = 1 << max(10, int(math.ceil(math.log2(len(env)))))
    power = np.abs(np.fft.rfft(env, n)) ** 2
    freq = np.fft.rfftfreq(n, 1 / rate)
    bands = [float(power[(freq >= lo) & (freq < hi)].sum()) for lo, hi in EMS_BANDS]
    total = sum(bands)
    if total <= 0:
        return None
    return bands[0] / total, bands[1] / total, bands[2] / total


def _mel_bank() -> np.ndarray:
    mel = lambda f: 2595 * np.log10(1 + f / 700)  # noqa: E731
    edges = 700 * (10 ** (np.linspace(mel(100.0), mel(7600.0), MEL_BANDS + 2) / 2595) - 1)
    bins = np.floor((NFFT + 1) * edges / SR).astype(int)
    bank = np.zeros((MEL_BANDS, NFFT // 2 + 1))
    for i in range(MEL_BANDS):
        a, b, c = bins[i], bins[i + 1], bins[i + 2]
        bank[i, a:b] = (np.arange(a, b) - a) / max(b - a, 1)
        bank[i, b:c] = (c - np.arange(b, c)) / max(c - b, 1)
    return bank


_MEL = _mel_bank()
_DCT = np.cos(np.pi * np.outer(np.arange(1, CEPSTRA + 1), 2 * np.arange(MEL_BANDS) + 1) / (2 * MEL_BANDS))


def _cepstra(x: np.ndarray, frames: int) -> np.ndarray:
    """MFCC 1–12 per 10 ms frame, after taking each mel band's background level (its quietest tenth) away."""
    y = np.append(x[0], x[1:] - 0.97 * x[:-1])
    windows = np.lib.stride_tricks.sliding_window_view(y, WIN)[::HOP][:frames] * np.hamming(WIN)
    energy = (np.abs(np.fft.rfft(windows, NFFT)) ** 2) @ _MEL.T + 1e-10
    noise = np.percentile(energy, 10, axis=0)
    return np.log(np.maximum(energy - noise, 0.05 * noise)) @ _DCT.T


def _lag_distance(c: np.ndarray, mask: np.ndarray, lag: int, jitter: int) -> np.ndarray:
    """Per frame: distance to the most alike frame about one period later (both speech), inf where none."""
    n = len(c)
    out = np.full(n, np.inf)
    for shift in range(max(1, lag - jitter), min(n - 1, lag + jitter) + 1):
        d = np.full(n, np.inf)
        d[: n - shift] = np.sqrt(((c[: n - shift] - c[shift:]) ** 2).sum(axis=1))
        d[: n - shift][~(mask[: n - shift] & mask[shift:])] = np.inf
        out = np.minimum(out, d)
    return out


def _window_mean(d: np.ndarray, width: int) -> np.ndarray:
    """Mean over each window of `width` frames, inf when less than 60 % of it could be compared."""
    if len(d) < width:
        return np.full(0, np.inf)
    ok = np.isfinite(d)
    total = np.lib.stride_tricks.sliding_window_view(np.where(ok, d, 0.0), width).sum(axis=1)
    count = np.lib.stride_tricks.sliding_window_view(ok.astype(np.float64), width).sum(axis=1)
    return np.where(count >= 0.6 * width, total / np.maximum(count, 1), np.inf)


def _repetitions(x: np.ndarray, mask: np.ndarray) -> tuple[int, float]:
    """Stretches where one unit (a sound, syllable or short word) is said three times or more, and their length."""
    n = len(mask)
    if mask.sum() < 3 * REPEAT_PERIODS.start or n > REPEAT_MAX_FRAMES:
        return 0, 0.0
    c = _cepstra(x, n)
    c = c - c[mask].mean(axis=0)
    c = c / (c[mask].std(axis=0) + 1e-9)
    curves: list[tuple[int, np.ndarray, np.ndarray, np.ndarray]] = []
    for lag in REPEAT_PERIODS:
        if 3 * lag + 2 >= n:
            break
        # One period at a time: unit 1 against unit 2 (at t) and unit 2 against unit 3 (at t + lag).
        alike = _window_mean(_lag_distance(c, mask, lag, max(2, lag // 8)), lag)
        both = _window_mean(_lag_distance(c, mask, lag, max(2, lag // 8)), 2 * lag)
        half = _window_mean(_lag_distance(c, mask, max(3, lag // 2), 0), 2 * lag)
        k = min(len(alike) - lag, len(both), len(half))
        if k > 0:
            curves.append((lag, alike[: k + lag], both[:k], half[:k]))
    finite = [a[np.isfinite(a)] for _, a, _, _ in curves]
    typical = np.concatenate(finite) if finite else np.array([])
    if not len(typical):
        return 0, 0.0
    limit = REPEAT_RATIO * float(np.median(typical))
    spans: list[tuple[int, int]] = []
    for lag, alike, both, half in curves:
        k = len(both)
        hit = (alike[:k] < limit) & (alike[lag : lag + k] < limit) & (half >= REPEAT_CONTRAST * both)
        spans.extend((int(t), int(t) + 3 * lag) for t in np.flatnonzero(hit))
    if not spans:
        return 0, 0.0
    spans.sort()
    merged = [list(spans[0])]
    for a, b in spans[1:]:
        if a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return len(merged), sum(b - a for a, b in merged) * HOP / SR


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
    voiced_frames = np.zeros(len(db), dtype=bool)
    voiced_frames[starts[voiced] // HOP] = True
    nuclei = _nuclei(db, mask, voiced_frames)
    shares = _ems(db, first, last)
    repeats, repeat_s = _repetitions(x, mask)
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
        nuclei=nuclei,
        ems_s=span if shares else 0.0,
        ems=tuple(v * span for v in shares) if shares else (0.0, 0.0, 0.0),
        repeats=repeats,
        repeat_s=repeat_s,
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
    # Whose voice (speaker_voice): `other` segments never enter the measures. None when not judged.
    speaker: str | None = None


class SpeechMeter:
    """Collects the segments of the current logical turn and reduces them to one numeric summary.

    It also keeps when the assistant's audio began and when the browser confirmed it was heard, so the
    time the person took to start answering can be measured. Holds numbers and clock readings only."""

    def __init__(self, clock: Callable[[], float] = time.monotonic, *, measures: bool = True) -> None:
        self._clock = clock
        self._segments: list[_Segment] = []
        self._events: deque[tuple[str, float]] = deque(maxlen=32)
        # False when only whose voice each segment was is wanted (SPEECH_FEATURES off): no summary is produced.
        self.measures = measures

    def now(self) -> float:
        return self._clock()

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
        speaker: str | None = None,
    ) -> None:
        self._segments.append(_Segment(measure, stop_at, transcribed, list(logprobs or []), speaker))
        if len(self._segments) > 64:
            self._segments.pop(0)

    def answering(self, onset: float | None) -> bool:
        """The speech began after an assistant utterance was heard to its end, and not while the next one played:
        the person is answering (no echo of the assistant, no talking over it)."""
        if onset is None:
            return False
        last = None
        for kind, at in self._events:
            if at <= onset:
                last = kind
        return last == "heard"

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
        return self.take_turn()[0]

    def take_turn(self) -> tuple[dict[str, Any] | None, str | None]:
        """Summary of the turn over the segments that are not another person's voice, whose voice the turn was
        (`patient`, `other`, `mixed`, `uncertain`; None when not judged), and a clean slate for the next one."""
        from speaker_voice import turn_speaker

        segments, self._segments = self._segments, []
        if not segments:
            return None, None
        speaker = turn_speaker([s.speaker for s in segments if s.speaker is not None])  # type: ignore[misc]
        segments = [s for s in segments if s.speaker != "other"]
        if not segments or not self.measures:
            return None, speaker
        return self._summary(segments), speaker

    def _summary(self, segments: list[_Segment]) -> dict[str, Any]:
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
        ems_s = sum(s.measure.ems_s for s in voiced if s.measure)
        ems = [sum(s.measure.ems[k] for s in voiced if s.measure) / ems_s if ems_s else None for k in range(3)]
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
            "nuclei": int(sum(s.measure.nuclei for s in voiced if s.measure)),
            "emsMs": round(ems_s * 1000),
            "emsSlow": r(ems[0], 3),
            "emsSyllabic": r(ems[1], 3),
            "emsFast": r(ems[2], 3),
            "repeats": int(sum(s.measure.repeats for s in voiced if s.measure)),
            "repeatMs": round(sum(s.measure.repeat_s for s in voiced if s.measure) * 1000),
        }
