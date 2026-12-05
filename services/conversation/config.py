"""Validated settings for the private conversation service."""

from __future__ import annotations

import math
import os
from collections.abc import Mapping
from dataclasses import dataclass


DEFAULT_WHISPER_INITIAL_PROMPT = (
    "Conversación en español de España durante una actividad guiada de terapia ocupacional en una cocina, "
    "poniendo la mesa. Respuestas habituales y naturales: sí, no, bien, regular, listo, ya está, he terminado, "
    "un momento, ¿me lo puede repetir?, ¿para qué?, del cero al cinco, lunes, martes, miércoles, jueves, "
    "viernes, sábado, domingo, izquierda, derecha, centro, sillas, mantel, platos, vasos, servilletas, "
    "cubiertos, cuchara, cuchillo, tenedor, cajón, armario, nevera."
)


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class Settings:
    token: str
    llm_base_url: str = "http://127.0.0.1:11434/v1"
    llm_model: str = "qwen3.5:9b"
    llm_max_tokens: int = 280
    whisper_device: str = "cuda"
    whisper_model: str = "large-v3"
    whisper_compute_type: str = "float16"
    whisper_initial_prompt: str | None = DEFAULT_WHISPER_INITIAL_PROMPT
    whisper_no_speech_prob: float = 0.75
    phonon_model_uri: str = "hf://gradium/phonon-40m-es"
    phonon_voice_index: int = 0
    phonon_voice: str = "Nerea"  # Castilian Spanish female voice of the Phonon catalog; empty uses the index
    vad_confidence: float = 0.68
    vad_start_secs: float = 0.3
    vad_stop_secs: float = 1.4
    vad_min_volume: float = 0.5
    vad_max_speech_short_secs: float = 8.0  # cap for closed/short answers (pain, yes/no, day, word) under ambient noise
    vad_max_speech_open_secs: float = 16.0  # cap for open-ended answers under continuous background noise
    allow_barge_in: bool = False
    user_turn_grace_secs: float = 1.0
    max_context_messages: int = 40
    tts_cancel_timeout_secs: float = 3.5
    cancel_timeout_secs: float = 4.5  # total budget of a control; stays above tts_cancel_timeout_secs
    ready_timeout_secs: float = 20.0
    turn_timeout_secs: float = 40.0
    # Declared, not verified against the real endpoint/model yet (see docs/conversation-integration.md).
    reasoning_effort: str = "none"


def _int(env: Mapping[str, str], name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(env.get(name, default))
    except ValueError as error:
        raise ConfigError(f"{name} must be an integer") from error
    if not low <= value <= high:
        raise ConfigError(f"{name} must be between {low} and {high}")
    return value


def _float(env: Mapping[str, str], name: str, default: float, low: float, high: float) -> float:
    raw = env.get(name)
    if raw is None:
        return default
    try:
        value = float(raw.strip())
    except ValueError as error:
        raise ConfigError(f"{name} must be a number") from error
    if not math.isfinite(value):
        raise ConfigError(f"{name} must be a finite number")
    if not low <= value <= high:
        raise ConfigError(f"{name} must be between {low:g} and {high:g}")
    return value


def _bool(env: Mapping[str, str], name: str, default: bool) -> bool:
    raw = env.get(name)
    if raw is None or not raw.strip():
        return default
    low = raw.strip().lower()
    if low in {"true", "1", "yes"}:
        return True
    if low in {"false", "0", "no"}:
        return False
    raise ConfigError(f"{name} must be true or false")


def load_settings(env: Mapping[str, str] | None = None) -> Settings:
    env = os.environ if env is None else env
    token = env.get("CONVERSATION_INTERNAL_TOKEN", "")
    if len(token) < 32:
        raise ConfigError("CONVERSATION_INTERNAL_TOKEN must have at least 32 characters")
    device = env.get("WHISPER_DEVICE", "cuda")
    if device not in {"cuda", "cpu", "mlx"}:
        raise ConfigError("WHISPER_DEVICE must be cuda, cpu or mlx")
    compute = env.get("WHISPER_COMPUTE_TYPE", "int8" if device == "cpu" else "float16")
    raw_prompt = env.get("WHISPER_INITIAL_PROMPT")
    initial_prompt = (
        DEFAULT_WHISPER_INITIAL_PROMPT
        if raw_prompt is None
        else (raw_prompt.strip() or None)
    )
    tts_cancel_timeout_secs = _float(
        env, "TTS_CANCEL_TIMEOUT_SECS", Settings.tts_cancel_timeout_secs, 0.5, 30.0
    )
    cancel_timeout_secs = max(Settings.cancel_timeout_secs, tts_cancel_timeout_secs + 1.0)
    return Settings(
        token=token,
        llm_base_url=env.get("LLM_BASE_URL", Settings.llm_base_url),
        llm_model=env.get("LLM_MODEL", Settings.llm_model),
        llm_max_tokens=_int(env, "LLM_MAX_TOKENS", Settings.llm_max_tokens, 16, 2048),
        whisper_device=device,
        whisper_model=env.get("WHISPER_MODEL", Settings.whisper_model),
        whisper_compute_type=compute,
        whisper_initial_prompt=initial_prompt,
        whisper_no_speech_prob=_float(env, "WHISPER_NO_SPEECH_PROB", Settings.whisper_no_speech_prob, 0.0, 1.0),
        phonon_model_uri=env.get("PHONON_MODEL_URI", Settings.phonon_model_uri),
        phonon_voice=env.get("PHONON_VOICE", Settings.phonon_voice).strip(),
        phonon_voice_index=_int(env, "PHONON_VOICE_INDEX", 0, 0, 1000),
        vad_confidence=_float(env, "VAD_CONFIDENCE", Settings.vad_confidence, 0.1, 0.95),
        vad_start_secs=_float(env, "VAD_START_SECS", Settings.vad_start_secs, 0.05, 2.0),
        vad_stop_secs=_float(env, "VAD_STOP_SECS", Settings.vad_stop_secs, 0.1, 5.0),
        vad_min_volume=_float(env, "VAD_MIN_VOLUME", Settings.vad_min_volume, 0.0, 1.0),
        vad_max_speech_short_secs=_float(
            env, "VAD_MAX_SPEECH_SHORT_SECS", Settings.vad_max_speech_short_secs, 0.0, 60.0
        ),
        vad_max_speech_open_secs=_float(
            env, "VAD_MAX_SPEECH_OPEN_SECS", Settings.vad_max_speech_open_secs, 0.0, 120.0
        ),
        allow_barge_in=_bool(env, "PROTOCOL_ALLOW_BARGE_IN", Settings.allow_barge_in),
        # Same unit and range (0–30000 ms) as the Node profile.
        user_turn_grace_secs=_float(env, "PROTOCOL_USER_TURN_GRACE_MS", Settings.user_turn_grace_secs * 1000, 0, 30_000) / 1000,
        max_context_messages=_int(env, "MAX_CONTEXT_MESSAGES", 40, 4, 200),
        tts_cancel_timeout_secs=tts_cancel_timeout_secs,
        cancel_timeout_secs=cancel_timeout_secs,
    )
