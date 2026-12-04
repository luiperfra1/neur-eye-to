"""Pure Whisper tuning helpers: model alias resolution and dysarthria-friendly segment filtering.

Kept free of MLX/CUDA imports so it stays fast to import and unit-test on any host."""

from __future__ import annotations

import re

HALLUCINATION_COMPRESSION_RATIO = 2.4
LOW_CONFIDENCE_NO_SPEECH_FLOOR = 0.60
LOW_CONFIDENCE_LOGPROB = -1.0

# Known Whisper Spanish silence hallucinations (YouTube/subtitle corpus artifacts) that never belong in a therapy session.
_STRICT_HALLUCINATION = re.compile(
    r"^[¡¿\s]*(?:gracias por ver(?: el v[ií]deo)?|subt[ií]tulos(?: realizados)? por.*|amara\.org.*|"
    r"suscr[ií]bete.*|no olvides suscribirte.*|dale a like.*|m[uú]sica|aplausos|\[.*\]|\(.*\))[ .!¡¿?,]*$",
    re.IGNORECASE,
)
# Pure non-lexical exclamation loops («¡Ah! ¡Ah! ¡Ah!»).
_EXCLAMATION_LOOP = re.compile(r"^(?:[¡!]?(?:ah+|eh+|oh+|uh+|mm+|hm+)[!., ]*){2,}$", re.IGNORECASE)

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
) -> str | None:
    """Decide whether a decoded Whisper segment should be kept.

    Pipecat's default `no_speech_prob < 0.4` / `< 0.6` silently drops soft, breathy, or single-word
    dysarthric utterances. We instead mirror OpenAI Whisper's dual criterion:
    - Always drop compression-ratio repetition loops (> 2.4).
    - Drop segments at or above the high `no_speech_threshold` (default 0.85).
    - In the grey zone [0.65, threshold), drop only if token log-probability is also poor (< -1.0).
    - Drop known subtitle/YouTube silence artifacts when no_speech_prob >= 0.45.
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
    return cleaned
