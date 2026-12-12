"""Whose voice each segment is: the patient's or someone else's. A local model, a voiceprint in memory only.

During an assessment the person answers the assistant; now and then a clinician may also speak to them in the
room, and the microphone hears both. This module learns the patient's voice from their first answers and then
labels every speech segment `patient`, `other` or `uncertain`, so that another voice does not feed the
measures of how the patient speaks and the recording can be split into the patient's track and the rest.

- Model: WeSpeaker CAM++ trained on VoxCeleb (Apache-2.0), ONNX, 512-dimensional embeddings, run with
  onnxruntime on the CPU (the service already depends on it). The weights (about 29 MB) are downloaded once from
  the Hugging Face hub into its local cache; nothing is sent anywhere.
- Features: 80-band log mel filterbank, Kaldi-compatible as WeSpeaker computes them (int16-scale samples, 25 ms
  Hamming windows every 10 ms, DC removed, pre-emphasis 0.97, 512-point FFT, bands from 20 Hz to 8 kHz),
  mean-normalised over the segment. Only the speech frames of a segment are used (`speech_mask`).
- Enrollment: speech segments of at least `enroll_min_segment_secs` that begin after an assistant utterance was
  heard (not while it plays: no echo of the assistant, no talking over it) are collected until they add up to
  `enroll_secs`. The largest group of mutually similar segments must hold most of that speech: a clinician who
  spoke during those answers falls outside the group and is left out; when no group dominates, learning goes on
  with the most recent segments and the console says that several voices were heard. Once learned, answers to
  the assistant are expected to be the patient's: when most recent answers are another voice, the voiceprint
  was learned from the wrong person and is learned again from those answers. The therapist can also ask for it.
- Labels: cosine similarity of the segment to the voiceprint. Short segments (under `min_label_secs` of speech)
  are never labelled `other`: their embedding is too unreliable. `uncertain` is routed with the patient.

Biometric data: the voiceprint and the enrollment embeddings live only in this process's memory for one session.
They are never written, logged or sent to Node; they are dropped when the session ends or when the therapist asks
to learn the voice again. Only labels, times and similarity scores leave this module.
"""

from __future__ import annotations

import math
import threading
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np
from loguru import logger

from speech_features import HOP, _runs, speech_mask

SR = 16000
DEFAULT_MODEL_REPO = "Wespeaker/wespeaker-voxceleb-campplus"
DEFAULT_MODEL_FILE = "voxceleb_CAM++.onnx"

Label = Literal["patient", "other", "uncertain", "unknown"]

# --- features -----------------------------------------------------------------------------------

N_MELS = 80
FRAME = 400  # 25 ms
SHIFT = 160  # 10 ms
NFFT = 512
MIN_FRAMES = 50  # 0.5 s of speech: below it an embedding says little about the speaker
_EPS = float(np.finfo(np.float32).eps)


def _mel(f: np.ndarray | float) -> np.ndarray | float:
    return 1127.0 * np.log(1.0 + np.asarray(f) / 700.0)


def _mel_banks() -> np.ndarray:
    mel_low, mel_high = float(_mel(20.0)), float(_mel(SR / 2))
    delta = (mel_high - mel_low) / (N_MELS + 1)
    left = mel_low + np.arange(N_MELS)[:, None] * delta
    center, right = left + delta, left + 2 * delta
    mel = np.asarray(_mel(SR / NFFT * np.arange(NFFT // 2)))[None, :]
    banks = np.maximum(0.0, np.minimum((mel - left) / (center - left), (right - mel) / (right - center)))
    return np.pad(banks, ((0, 0), (0, 1))).T  # (257, 80): the Nyquist bin carries no weight, as in Kaldi


_BANKS = _mel_banks()
_WINDOW = 0.54 - 0.46 * np.cos(2 * np.pi * np.arange(FRAME) / (FRAME - 1))


def fbank(audio: np.ndarray) -> np.ndarray:
    """(frames, 80) log mel energies of float samples in [-1, 1] at 16 kHz, mean-normalised over time."""
    x = np.asarray(audio, dtype=np.float64) * 32768.0
    if len(x) < FRAME:
        return np.zeros((0, N_MELS), dtype=np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(x, FRAME)[::SHIFT]
    frames = frames - frames.mean(axis=1, keepdims=True)
    emphasised = np.empty_like(frames)
    emphasised[:, 1:] = frames[:, 1:] - 0.97 * frames[:, :-1]
    emphasised[:, 0] = frames[:, 0] * (1 - 0.97)
    power = np.abs(np.fft.rfft(emphasised * _WINDOW, n=NFFT)) ** 2
    mel = np.log(np.maximum(power @ _BANKS, _EPS))
    return (mel - mel.mean(axis=0, keepdims=True)).astype(np.float32)


def speech_only(audio: np.ndarray, mask: np.ndarray | None = None, margin: int = 3) -> np.ndarray:
    """The speech of a segment without its silences (the VAD's pre-roll, pauses, the closing silence)."""
    x = np.asarray(audio, dtype=np.float32)
    m = speech_mask(x) if mask is None else mask
    parts = [
        x[max(0, (s - margin) * HOP) : min(len(x), (e + margin) * HOP)] for value, s, e in _runs(m) if value
    ]
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


class Embedder:
    """Speaker embeddings from the ONNX model. Thread-safe (onnxruntime sessions are)."""

    def __init__(self, path: str, threads: int = 2) -> None:
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        self._session = ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])
        self._input = self._session.get_inputs()[0].name

    def embed(self, speech: np.ndarray) -> np.ndarray | None:
        """Unit-length embedding of speech-only samples; None when there is too little speech."""
        feats = fbank(speech)
        if len(feats) < MIN_FRAMES:
            return None
        out = np.asarray(self._session.run(None, {self._input: feats[None]})[0][0], dtype=np.float64)
        norm = float(np.linalg.norm(out))
        return (out / norm).astype(np.float32) if norm > 0 and math.isfinite(norm) else None


_lock = threading.Lock()
_embedders: dict[tuple[str, str], Embedder] = {}


def load_embedder(repo: str = DEFAULT_MODEL_REPO, filename: str = DEFAULT_MODEL_FILE) -> Embedder:
    """Blocking (call from a thread): downloads the model once into the Hugging Face cache and loads it."""
    key = (repo, filename)
    with _lock:
        if key not in _embedders:
            from huggingface_hub import hf_hub_download

            _embedders[key] = Embedder(hf_hub_download(repo, filename))
        return _embedders[key]


# --- what one segment carries -------------------------------------------------------------------


@dataclass
class VoiceSample:
    """Computed off the event loop for one segment. The audio itself is not kept."""

    embedding: np.ndarray | None
    speech_s: float
    duration_s: float  # real audio of the segment (the synthetic trailing pad excluded)
    lead_s: float = 0.0  # from the segment start to its first speech (the VAD's pre-roll)
    # Speech-only windows of long segments, for the timeline: (start s, end s, speech s, embedding) in segment time.
    windows: list[tuple[float, float, float, np.ndarray]] = field(default_factory=list)


def measure_voice(
    embedder: Embedder, audio: np.ndarray, *, pad_s: float = 0.0, window_s: float = 1.5, hop_s: float = 0.75, split_s: float = 3.0
) -> VoiceSample:
    """Embedding of the segment's speech and, for segments of `split_s` of speech or more, of its windows."""
    pad = int(round(pad_s * SR))
    x = np.asarray(audio[: len(audio) - pad] if pad else audio, dtype=np.float32)
    mask = speech_mask(x)
    speech_s = float(mask.sum()) * HOP / SR
    sample = VoiceSample(None, speech_s, len(x) / SR)
    if not mask.any():
        return sample
    sample.lead_s = float(np.argmax(mask)) * HOP / SR
    sample.embedding = embedder.embed(speech_only(x, mask))
    if speech_s >= split_s:
        win, hop = int(window_s * SR / HOP), int(hop_s * SR / HOP)
        for start in range(0, max(1, len(mask) - win + 1), hop):
            part = mask[start : start + win]
            # Windows mostly made of silence say nothing about who spoke.
            if part.sum() < 0.5 * win:
                continue
            emb = embedder.embed(speech_only(x[start * HOP : (start + win) * HOP], part))
            if emb is not None:
                end = min(len(x), (start + win) * HOP) / SR
                sample.windows.append((start * HOP / SR, end, float(part.sum()) * HOP / SR, emb))
    return sample


# --- the session's voiceprint -------------------------------------------------------------------


@dataclass(frozen=True)
class VoiceConfig:
    enroll_secs: float = 10.0
    enroll_min_segment_secs: float = 0.8
    # Candidates kept while learning; beyond it the oldest go, so a clinician's early words do not stay forever.
    enroll_max_segments: int = 16
    # Two answers of the same voice are at least this similar to the group they form (CAM++, 1–3 s of speech;
    # 0.4 lets the variable voice of severe dysarthria form a group, measured on TORGO).
    consistency: float = 0.4
    # Share of the collected speech the patient's group must hold.
    majority: float = 0.6
    # Once learned, answers to the assistant are expected to be the patient's: when this many of the last
    # `check_window` answers are another voice, the voiceprint is taken to be wrong and learned again.
    check_window: int = 6
    check_other: int = 4
    patient: float = 0.45  # similarity to the voiceprint at or above which a segment is the patient's
    other: float = 0.25  # below which (with enough speech) it is another voice; in between, uncertain
    min_label_secs: float = 1.0
    window_secs: float = 1.5
    hop_secs: float = 0.75
    split_secs: float = 3.0


@dataclass(frozen=True)
class SegmentRef:
    connection_id: str
    segment: int
    start_ms: int
    end_ms: int


@dataclass
class _Candidate:
    ref: SegmentRef
    embedding: np.ndarray
    speech_s: float


@dataclass(frozen=True)
class Verdict:
    label: Label
    score: float | None


def _unit(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return (v / n).astype(np.float32) if n > 0 else v


class VoiceProfile:
    """The patient's voice in one session: learning, then labelling. Lives in memory only (see the module notes)."""

    def __init__(self, config: VoiceConfig | None, embedder: Embedder | None) -> None:
        self.config = config or VoiceConfig()
        self.embedder = embedder
        self._print: np.ndarray | None = None
        self._candidates: list[_Candidate] = []
        self.mixed = False  # several voices were heard while learning and none dominated yet
        self.relearned = 0  # times the voiceprint was dropped because the answers did not match it
        self._recent: deque[tuple[_Candidate, str]] = deque(maxlen=self.config.check_window)
        self.listeners: list[Callable[[dict[str, Any]], None]] = []

    @property
    def state(self) -> Literal["off", "learning", "learned"]:
        if self.embedder is None:
            return "off"
        return "learned" if self._print is not None else "learning"

    def snapshot(self) -> dict[str, Any]:
        heard = sum(c.speech_s for c in self._candidates) if self._print is None else self.config.enroll_secs
        return {
            "state": self.state,
            "speechMs": int(round(min(heard, self.config.enroll_secs) * 1000)),
            "targetMs": int(round(self.config.enroll_secs * 1000)),
            "mixed": self.mixed and self._print is None,
            "relearned": self.relearned,
        }

    def _changed(self) -> None:
        snap = self.snapshot()
        for listener in list(self.listeners):
            try:
                listener(snap)
            except Exception as error:  # a closed connection must not break the others
                logger.warning("voice profile listener failed: {}", type(error).__name__)

    def reset(self) -> None:
        """The therapist asks to learn the voice again: everything learned so far is dropped."""
        self.clear()
        self._changed()

    def clear(self) -> None:
        self._print = None
        self._candidates.clear()
        self._recent.clear()
        self.mixed = False

    def score(self, embedding: np.ndarray | None) -> float | None:
        if embedding is None or self._print is None:
            return None
        return round(float(np.dot(embedding, self._print)), 3)

    def label(self, embedding: np.ndarray | None, speech_s: float) -> Verdict:
        if self._print is None:
            return Verdict("unknown", None)
        score = self.score(embedding)
        if score is None:
            return Verdict("uncertain", None)
        if score >= self.config.patient:
            return Verdict("patient", score)
        if score < self.config.other and speech_s >= self.config.min_label_secs:
            return Verdict("other", score)
        return Verdict("uncertain", score)

    def observe(self, sample: VoiceSample, ref: SegmentRef, *, eligible: bool) -> tuple[Verdict, list[tuple[SegmentRef, Verdict]]]:
        """Label of the segment and, when this segment completes the learning, the labels of the segments it was
        learned from (they were `unknown` until now)."""
        if self.embedder is None:
            return Verdict("unknown", None), []
        if self._print is not None:
            verdict = self.label(sample.embedding, sample.speech_s)
            if eligible and sample.embedding is not None and sample.speech_s >= self.config.min_label_secs:
                self._recent.append((_Candidate(ref, sample.embedding, sample.speech_s), verdict.label))
                if sum(1 for _, label in self._recent if label == "other") >= self.config.check_other:
                    # Most answers to the assistant are not this voice: it was not the patient's. Learn again,
                    # starting from these recent answers.
                    recent = [c for c, _ in self._recent]
                    self.clear()
                    self.relearned += 1
                    self._candidates.extend(recent)
                    learned = self._try_learn()
                    self._changed()
                    if learned:
                        relabels = [(c.ref, self.label(c.embedding, c.speech_s)) for c in self._candidates if c.ref != ref]
                        self._candidates.clear()
                        return self.label(sample.embedding, sample.speech_s), relabels
                    return Verdict("unknown", None), [(c.ref, Verdict("unknown", None)) for c in recent if c.ref != ref]
            return verdict, []
        if not eligible or sample.embedding is None or sample.speech_s < self.config.enroll_min_segment_secs:
            return Verdict("unknown", None), []
        self._candidates.append(_Candidate(ref, sample.embedding, sample.speech_s))
        if len(self._candidates) > self.config.enroll_max_segments:
            self._candidates.pop(0)
        learned = self._try_learn()
        if not learned:
            self._changed()
            return Verdict("unknown", None), []
        relabels = [(c.ref, self.label(c.embedding, c.speech_s)) for c in self._candidates if c.ref != ref]
        verdict = self.label(sample.embedding, sample.speech_s)
        self._candidates.clear()  # the voiceprint is all that is kept from here on
        self._changed()
        return verdict, relabels

    def _try_learn(self) -> bool:
        cfg = self.config
        cands = self._candidates
        total = sum(c.speech_s for c in cands)
        if total < cfg.enroll_secs or len(cands) < 3:
            return False
        emb = np.stack([c.embedding for c in cands]).astype(np.float64)
        w = np.array([c.speech_s for c in cands])
        # Every segment seeds a group of the segments like it; the group holding the most speech is the voice that
        # answered most (a consistent clinician's voice must not win over a patient whose voice varies more).
        group: set[int] = set()
        for seed in range(len(cands)):
            members = {seed}
            for _ in range(4):
                idx = sorted(members)
                centroid = _unit((emb[idx] * w[idx, None]).sum(axis=0))
                new = {i for i in range(len(cands)) if float(emb[i] @ centroid) >= cfg.consistency}
                if not new or new == members:
                    members = new or members
                    break
                members = new
            if not group or float(w[sorted(members)].sum()) > float(w[sorted(group)].sum()):
                group = members
        idx = sorted(group)
        held = float(w[idx].sum())
        if len(idx) < 3 or held < cfg.enroll_secs:
            self.mixed = held < cfg.majority * total
            return False
        if held < cfg.majority * total:
            self.mixed = True
            return False
        self._print = _unit((emb[idx] * w[idx, None]).sum(axis=0))
        self.mixed = False
        return True


def turn_speaker(labels: list[str]) -> Literal["patient", "other", "mixed", "uncertain"] | None:
    """One logical turn from its segments' labels (a segment is `mixed` when another voice speaks inside it);
    None while the voice is not learned (or no labels)."""
    known = [label for label in labels if label != "unknown"]
    if not known:
        return None
    others = sum(1 for label in known if label == "other")
    if others == len(known):
        return "other"
    if others or "mixed" in known:
        return "mixed"
    return "patient" if all(label == "patient" for label in known) else "uncertain"


def spans(sample: VoiceSample, profile: VoiceProfile, start_ms: int) -> tuple[list[dict[str, Any]], bool]:
    """Timeline spans of a long segment from its windows: consecutive windows with the same label are joined and
    the boundary between two labels falls halfway between their windows. `mixed` when the patient and another
    voice both appear in the segment."""
    if not sample.windows or profile.state != "learned":
        return [], False
    labelled = [(a, b, profile.label(e, speech).label) for a, b, speech, e in sample.windows]
    out: list[dict[str, Any]] = []
    for i, (a, b, label) in enumerate(labelled):
        lo = 0.0 if i == 0 else (a + labelled[i - 1][1]) / 2
        hi = sample.duration_s if i == len(labelled) - 1 else (b + labelled[i + 1][0]) / 2
        if out and out[-1]["label"] == label:
            out[-1]["endMs"] = start_ms + int(round(hi * 1000))
        else:
            out.append({"startMs": start_ms + int(round(lo * 1000)), "endMs": start_ms + int(round(hi * 1000)), "label": label})
    kinds = {s["label"] for s in out}
    return out[:64], "other" in kinds and bool(kinds & {"patient", "uncertain"})


class VoiceLink:
    """One media connection's view of the session's voiceprint: labels its segments and tells Node where they
    are in this connection's audio stream (milliseconds since its first sample). `send(kind, fields)` queues an
    event to Node; it carries labels, times and scores, never the voiceprint."""

    def __init__(self, profile: VoiceProfile, connection_id: str, send: Callable[[str, dict[str, Any]], None]) -> None:
        self.profile = profile
        self.connection_id = connection_id
        self._send = send

    def _segment(self, ref: SegmentRef, verdict: Verdict, parts: list[dict[str, Any]], mixed: bool) -> None:
        self._send(
            "patient.voice_segment",
            {
                "connectionId": ref.connection_id,
                "segment": ref.segment,
                "startMs": ref.start_ms,
                "endMs": max(ref.start_ms + 1, ref.end_ms),
                "label": verdict.label,
                "score": verdict.score,
                "mixed": mixed,
                "spans": parts,
            },
        )

    def observe(self, sample: VoiceSample, segment: int, start_ms: int, end_ms: int, *, eligible: bool) -> str | None:
        """Label of this segment for its turn (`mixed` when another voice speaks inside it); None when off."""
        if self.profile.embedder is None:
            return None
        ref = SegmentRef(self.connection_id, segment, start_ms, end_ms)
        verdict, relabels = self.profile.observe(sample, ref, eligible=eligible)
        parts, mixed = spans(sample, self.profile, start_ms) if verdict.label != "unknown" else ([], False)
        self._segment(ref, verdict, parts, mixed)
        for old, label in relabels:
            self._segment(old, label, [], False)
        return "mixed" if mixed else verdict.label
