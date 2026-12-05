"""Pure Whisper tuning helpers: model alias resolution and dysarthria-friendly segment filtering.

Kept free of MLX/CUDA imports so it stays fast to import and unit-test on any host."""

from __future__ import annotations

import re

HALLUCINATION_COMPRESSION_RATIO = 2.4
LOW_CONFIDENCE_NO_SPEECH_FLOOR = 0.60
LOW_CONFIDENCE_LOGPROB = -1.0

# Stricter thresholds for common Spanish Whisper noise hallucinations («Gracias.», «Muchas gracias.», etc.).
AMBIENT_HALLUCINATION_NO_SPEECH = 0.30
AMBIENT_HALLUCINATION_LOGPROB = -0.55
AMBIENT_HALLUCINATION_MIN_RMS = 0.012
AMBIENT_HALLUCINATION_MIN_DURATION_SECS = 0.35

# Gentle pre-Whisper floor: rejects near-silent VAD tails without dropping quiet/dysarthric voices.
MIN_AUDIO_DURATION_SECS = 0.25
MIN_AUDIO_RMS = 0.004
MIN_AUDIO_PEAK = 0.02

# Known Whisper Spanish silence hallucinations (YouTube/subtitle corpus artifacts) that never belong in a therapy session.
_STRICT_HALLUCINATION = re.compile(
    r"^[¡¿\s]*(?:gracias por ver(?: el v[ií]deo)?|subt[ií]tulos(?: realizados)? por.*|amara\.org.*|"
    r"suscr[ií]bete.*|no olvides suscribirte.*|dale a like.*|m[uú]sica|aplausos|\[.*\]|\(.*\))[ .!¡¿?,]*$",
    re.IGNORECASE,
)
# Short courtesy/closing phrases that Whisper large-v3 frequently hallucinates on ambient room noise or speaker tails.
# Kept only when acoustic and decoding confidence clearly indicate real speech.
_AMBIENT_HALLUCINATION = re.compile(
    r"^[¡¿\s]*(?:muchas\s+gracias|gracias(?:\s+a\s+todos)?|de\s+nada|adi[oó]s|hasta\s+(?:luego|pronto)|"
    r"nos\s+vemos|chao|chau|bye(?:\s+bye)?|am[eé]n)[ .!¡¿?,]*$",
    re.IGNORECASE,
)
# Pure non-lexical exclamation loops («¡Ah! ¡Ah! ¡Ah!»).
_EXCLAMATION_LOOP = re.compile(r"^(?:[¡!]?(?:ah+|eh+|oh+|uh+|mm+|hm+)[!., ]*){2,}$", re.IGNORECASE)


def has_speech_energy(audio_rms: float, peak: float, duration_secs: float) -> bool:
    """Reject empty/near-silent chunks before running Whisper to prevent silence hallucinations."""
    if duration_secs < MIN_AUDIO_DURATION_SECS:
        return False
    return audio_rms >= MIN_AUDIO_RMS or peak >= MIN_AUDIO_PEAK


FASTER_WHISPER_ALIASES = {
    "large-v3": "large-v3",
    "large-v3-turbo": "deepdml/faster-whisper-large-v3-turbo-ct2",
}
MLX_WHISPER_ALIASES = {
    "large-v3": "mlx-community/whisper-large-v3-mlx",
    "large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
}


def resolve_whisper_model(name: str, device: str) -> str:
    table = MLX_WHISPER_ALIASES if device == "mlx" else FASTER_WHISPER_ALIASES
    return table.get(name, name)


def accept_segment(
    text: str,
    *,
    no_speech_prob: float,
    avg_logprob: float | None = None,
    compression_ratio: float | None = None,
    no_speech_threshold: float = 0.75,
    audio_rms: float | None = None,
    duration_secs: float | None = None,
) -> str | None:
    """Decide whether a decoded Whisper segment should be kept.

    Pipecat's default `no_speech_prob < 0.4` / `< 0.6` silently drops soft, breathy, or single-word
    dysarthric utterances. We instead mirror OpenAI Whisper's dual criterion:
    - Always drop compression-ratio repetition loops (> 2.4).
    - Drop segments at or above the high `no_speech_threshold` (default 0.75).
    - In the grey zone [0.60, threshold), drop only if token log-probability is also poor (< -1.0).
    - Always drop known YouTube/subtitle silence artifacts and exclamation loops.
    - Require strong acoustic + decoding confidence for common ambient-noise hallucinations («Gracias.»).
    """
    cleaned = text.strip()
    if not cleaned:
        return None
    if compression_ratio is not None and compression_ratio > HALLUCINATION_COMPRESSION_RATIO:
        return None
    if no_speech_prob >= no_speech_threshold:
        return None
    if (
        no_speech_prob >= LOW_CONFIDENCE_NO_SPEECH_FLOOR
        and avg_logprob is not None
        and avg_logprob < LOW_CONFIDENCE_LOGPROB
    ):
        return None
    if _STRICT_HALLUCINATION.match(cleaned) or _EXCLAMATION_LOOP.match(cleaned):
        return None
    if _AMBIENT_HALLUCINATION.match(cleaned):
        if no_speech_prob >= AMBIENT_HALLUCINATION_NO_SPEECH:
            return None
        if avg_logprob is not None and avg_logprob < AMBIENT_HALLUCINATION_LOGPROB:
            return None
        if audio_rms is not None and audio_rms < AMBIENT_HALLUCINATION_MIN_RMS:
            return None
        if duration_secs is not None and duration_secs < AMBIENT_HALLUCINATION_MIN_DURATION_SECS:
            return None
    return cleaned
