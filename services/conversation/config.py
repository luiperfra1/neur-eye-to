"""Validated settings for the private conversation service."""

from __future__ import annotations

import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from loguru import logger

GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
_GEMINI_KEY_RE = re.compile(r"^[A-Za-z0-9._\-]{20,300}$")
_PLACEHOLDER_MARKERS = ("your-", "your_", "changeme", "placeholder", "tu_token", "tu-token", "api_key", "api-key")
_INLINE_COMMENT_RE = re.compile(r"\s+#.*$")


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
    llm_provider: str = "ollama"
    llm_base_url: str = "http://127.0.0.1:11434/v1"
    llm_model: str = "qwen3.5:9b"
    llm_api_key: str = field(default="ollama", repr=False)
    ollama_base_url: str = "http://127.0.0.1:11434/v1"
    ollama_model: str = "qwen3.5:9b"
    # Gemini stays available for switching from Configuración whenever a valid key is in the environment.
    gemini_api_key: str | None = field(default=None, repr=False)
    gemini_model: str = DEFAULT_GEMINI_MODEL
    gemini_base_url: str = GEMINI_OPENAI_BASE_URL
    # Where the service keeps the model chosen in Configuración (it outlives restarts and overrides LLM_PROVIDER).
    state_dir: str = ""
    llm_max_tokens: int = 280
    # Ollama unloads an idle model after 5 min by default: a light ping keeps it resident (0 disables the ping).
    ollama_keepalive_secs: int = 240
    # After a Gemini outage, rate limit or timeout, calls go to Ollama for this long before Gemini is tried again.
    gemini_cooldown_secs: int = 60
    whisper_device: str = "cuda"
    # Turbo keeps large-v3's encoder with a 4-layer decoder: several times faster, close accuracy in Spanish.
    whisper_model: str = "large-v3-turbo"
    whisper_compute_type: str = "float16"
    whisper_initial_prompt: str | None = DEFAULT_WHISPER_INITIAL_PROMPT
    whisper_no_speech_prob: float = 0.75
    phonon_model_uri: str = "hf://gradium/phonon-40m-es"
    phonon_voice_index: int = 0
    phonon_voice: str = "Nerea"  # Castilian Spanish female voice of the Phonon catalog; empty uses the index
    phonon_duration_delta: float = 0.25  # Phonon native speaking pace: 0.0 normal, >0 slower (0.25–0.50 calm), <0 faster
    vad_confidence: float = 0.68
    vad_start_secs: float = 0.3
    vad_stop_secs: float = 1.4  # silence that ends speech on open questions (and when the question is unknown)
    vad_stop_secs_short: float = 0.9  # same, on short/closed questions (pain, yes/no, a day, a word)
    vad_min_volume: float = 0.5
    vad_max_speech_short_secs: float = 8.0  # cap for closed/short answers (pain, yes/no, day, word) under ambient noise
    vad_max_speech_open_secs: float = 16.0  # cap for open-ended answers under continuous background noise
    allow_barge_in: bool = False
    user_turn_grace_secs: float = 1.0
    user_turn_grace_short_secs: float = 0.5  # continuation grace on short/closed questions
    max_context_messages: int = 40
    tts_cancel_timeout_secs: float = 3.5
    cancel_timeout_secs: float = 4.5  # total budget of a control; stays above tts_cancel_timeout_secs
    ready_timeout_secs: float = 20.0
    turn_timeout_secs: float = 40.0
    # Declared, not verified against the real endpoint/model yet (see docs/conversation-integration.md).
    reasoning_effort: str = "none"
    # Who writes the narrative of the clinical report draft: "local" (Ollama on this server, nothing leaves it),
    # "active" (the configured provider, Gemini included) or "off" (Node keeps its rule-based template).
    report_llm: str = "local"
    report_max_tokens: int = 1800
    report_timeout_secs: float = 150.0
    # Numeric measures of how the person speaks (timing, pitch, voice), computed in memory per segment.
    speech_features: bool = True
    # Whose voice each segment is (speaker_voice.py): the patient's voice is learned from their first answers and
    # another voice (a clinician in the room) is kept out of the speech measures and the patient's track. Local
    # model, downloaded once from the Hugging Face hub; the voiceprint lives in memory only.
    speaker_separation: bool = True
    speaker_model_repo: str = "Wespeaker/wespeaker-voxceleb-campplus"
    speaker_model_file: str = "voxceleb_CAM++.onnx"
    speaker_enroll_secs: float = 10.0
    speaker_patient_threshold: float = 0.45
    speaker_other_threshold: float = 0.25


def _int(env: Mapping[str, str], name: str, default: int, low: int, high: int) -> int:
    if env.get(name) is None:
        return default
    try:
        value = int(_clean_env(env[name]))  # an empty value is an error, not the default
    except ValueError as error:
        raise ConfigError(f"{name} must be an integer") from error
    if not low <= value <= high:
        raise ConfigError(f"{name} must be between {low} and {high}")
    return value


def _float(env: Mapping[str, str], name: str, default: float, low: float, high: float) -> float:
    if env.get(name) is None:
        return default
    try:
        value = float(_clean_env(env[name]))  # an empty value is an error, not the default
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


def _keepalive(env: Mapping[str, str]) -> int:
    value = _int(env, "OLLAMA_KEEPALIVE_SECS", Settings.ollama_keepalive_secs, 0, 3600)
    if 0 < value < 30:
        raise ConfigError("OLLAMA_KEEPALIVE_SECS must be 0 (disabled) or between 30 and 3600")
    return value


def _is_gemini_model(model: str) -> bool:
    return model.strip().lower().startswith("gemini")


def _clean_env(raw: str | None) -> str:
    if not raw:
        return ""
    return _INLINE_COMMENT_RE.sub("", raw).strip()


def _valid_gemini_key(raw: str | None) -> str | None:
    key = _clean_env(raw)
    if not key:
        return None
    if not _GEMINI_KEY_RE.fullmatch(key):
        return None
    low = key.lower()
    if any(word in low for word in _PLACEHOLDER_MARKERS):
        return None
    if len(set(key)) < 6:
        return None
    return key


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
    provider_cfg = _clean_env(env.get("LLM_PROVIDER", "auto")).lower() or "auto"
    if provider_cfg not in {"auto", "ollama", "gemini"}:
        raise ConfigError("LLM_PROVIDER must be auto, ollama or gemini")
    ollama_base_url = _clean_env(env.get("LLM_BASE_URL")) or Settings.llm_base_url
    raw_model = _clean_env(env.get("LLM_MODEL")) or Settings.llm_model
    ollama_model = (
        _clean_env(env.get("OLLAMA_MODEL"))
        or (Settings.llm_model if _is_gemini_model(raw_model) else raw_model)
    )
    gemini_base_url = _clean_env(env.get("GEMINI_BASE_URL")) or GEMINI_OPENAI_BASE_URL
    gemini_key = _valid_gemini_key(env.get("GEMINI_API_KEY"))

    want_gemini = provider_cfg == "gemini" or (provider_cfg == "auto" and _is_gemini_model(raw_model))
    if want_gemini and gemini_key:
        llm_provider = "gemini"
        llm_base_url = gemini_base_url
        llm_api_key = gemini_key
        llm_model = (
            raw_model
            if _is_gemini_model(raw_model)
            else (env.get("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL)
        )
    else:
        if want_gemini and not gemini_key:
            logger.warning("Gemini model selected without a valid GEMINI_API_KEY; falling back to Ollama")
        llm_provider = "ollama"
        llm_base_url = ollama_base_url
        llm_api_key = "ollama"
        llm_model = ollama_model

    tts_cancel_timeout_secs = _float(
        env, "TTS_CANCEL_TIMEOUT_SECS", Settings.tts_cancel_timeout_secs, 0.5, 30.0
    )
    cancel_timeout_secs = max(Settings.cancel_timeout_secs, tts_cancel_timeout_secs + 1.0)
    report_llm = _clean_env(env.get("REPORT_LLM", Settings.report_llm)).lower() or Settings.report_llm
    if report_llm not in {"local", "active", "off"}:
        raise ConfigError("REPORT_LLM must be local, active or off")
    vad_stop = _float(env, "VAD_STOP_SECS", Settings.vad_stop_secs, 0.1, 5.0)
    # Same unit and range (0–30000 ms) as the Node profile.
    grace = _float(env, "PROTOCOL_USER_TURN_GRACE_MS", Settings.user_turn_grace_secs * 1000, 0, 30_000) / 1000
    patient_threshold = _float(env, "SPEAKER_PATIENT_THRESHOLD", Settings.speaker_patient_threshold, -1.0, 1.0)
    other_threshold = _float(env, "SPEAKER_OTHER_THRESHOLD", Settings.speaker_other_threshold, -1.0, 1.0)
    if other_threshold > patient_threshold:
        raise ConfigError("SPEAKER_OTHER_THRESHOLD must not be above SPEAKER_PATIENT_THRESHOLD")
    return Settings(
        token=token,
        llm_provider=llm_provider,
        llm_base_url=llm_base_url,
        llm_model=llm_model,
        llm_api_key=llm_api_key,
        ollama_base_url=ollama_base_url,
        ollama_model=ollama_model,
        gemini_api_key=gemini_key,
        gemini_model=(
            raw_model
            if _is_gemini_model(raw_model)
            else (env.get("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL)
        ),
        gemini_base_url=gemini_base_url,
        state_dir=_clean_env(env.get("SERVICE_STATE_DIR")) or os.path.join(os.path.dirname(os.path.abspath(__file__)), "state"),
        llm_max_tokens=_int(env, "LLM_MAX_TOKENS", Settings.llm_max_tokens, 16, 2048),
        ollama_keepalive_secs=_keepalive(env),
        gemini_cooldown_secs=_int(env, "GEMINI_COOLDOWN_SECS", Settings.gemini_cooldown_secs, 0, 3600),
        whisper_device=device,
        whisper_model=_clean_env(env.get("WHISPER_MODEL")) or Settings.whisper_model,
        whisper_compute_type=compute,
        whisper_initial_prompt=initial_prompt,
        whisper_no_speech_prob=_float(env, "WHISPER_NO_SPEECH_PROB", Settings.whisper_no_speech_prob, 0.0, 1.0),
        phonon_model_uri=env.get("PHONON_MODEL_URI", Settings.phonon_model_uri),
        phonon_voice=env.get("PHONON_VOICE", Settings.phonon_voice).strip(),
        phonon_voice_index=_int(env, "PHONON_VOICE_INDEX", 0, 0, 1000),
        phonon_duration_delta=_float(
            env, "PHONON_DURATION_DELTA", Settings.phonon_duration_delta, -1.0, 1.5
        ),
        vad_confidence=_float(env, "VAD_CONFIDENCE", Settings.vad_confidence, 0.1, 0.95),
        vad_start_secs=_float(env, "VAD_START_SECS", Settings.vad_start_secs, 0.05, 2.0),
        vad_stop_secs=vad_stop,
        # A short question never waits longer than an open one.
        vad_stop_secs_short=min(vad_stop, _float(env, "VAD_STOP_SECS_SHORT", Settings.vad_stop_secs_short, 0.1, 5.0)),
        vad_min_volume=_float(env, "VAD_MIN_VOLUME", Settings.vad_min_volume, 0.0, 1.0),
        vad_max_speech_short_secs=_float(
            env, "VAD_MAX_SPEECH_SHORT_SECS", Settings.vad_max_speech_short_secs, 0.0, 60.0
        ),
        vad_max_speech_open_secs=_float(
            env, "VAD_MAX_SPEECH_OPEN_SECS", Settings.vad_max_speech_open_secs, 0.0, 120.0
        ),
        allow_barge_in=_bool(env, "PROTOCOL_ALLOW_BARGE_IN", Settings.allow_barge_in),
        user_turn_grace_secs=grace,
        user_turn_grace_short_secs=min(
            grace,
            _float(env, "PROTOCOL_USER_TURN_GRACE_SHORT_MS", Settings.user_turn_grace_short_secs * 1000, 0, 30_000) / 1000,
        ),
        max_context_messages=_int(env, "MAX_CONTEXT_MESSAGES", 40, 4, 200),
        tts_cancel_timeout_secs=tts_cancel_timeout_secs,
        cancel_timeout_secs=cancel_timeout_secs,
        report_llm=report_llm,
        report_max_tokens=_int(env, "REPORT_MAX_TOKENS", Settings.report_max_tokens, 256, 8192),
        report_timeout_secs=_float(env, "REPORT_TIMEOUT_SECS", Settings.report_timeout_secs, 10.0, 600.0),
        speech_features=_bool(env, "SPEECH_FEATURES", Settings.speech_features),
        speaker_separation=_bool(env, "SPEAKER_SEPARATION", Settings.speaker_separation),
        speaker_model_repo=_clean_env(env.get("SPEAKER_MODEL_REPO")) or Settings.speaker_model_repo,
        speaker_model_file=_clean_env(env.get("SPEAKER_MODEL_FILE")) or Settings.speaker_model_file,
        speaker_enroll_secs=_float(env, "SPEAKER_ENROLL_SECS", Settings.speaker_enroll_secs, 4.0, 60.0),
        speaker_patient_threshold=patient_threshold,
        speaker_other_threshold=other_threshold,
    )
