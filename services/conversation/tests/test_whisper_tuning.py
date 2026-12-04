"""Whisper large-v3 defaults, project initial_prompt, no_speech_prob filtering, and VAD tuning."""

import pytest

from config import ConfigError, DEFAULT_WHISPER_INITIAL_PROMPT, load_settings
from tests.fakes import TOKEN
from whisper_tuning import accept_segment, resolve_whisper_model


def test_defaults_use_large_v3_project_prompt_and_dysarthria_friendly_vad():
    s = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN})
    assert s.whisper_model == "large-v3"
    assert s.whisper_initial_prompt == DEFAULT_WHISPER_INITIAL_PROMPT
    assert "terapia ocupacional" in s.whisper_initial_prompt
    # Memory recall targets are intentionally omitted from the default prompt.
    assert "imán" not in s.whisper_initial_prompt.lower()
    assert "marta" not in s.whisper_initial_prompt.lower()
    assert s.whisper_no_speech_prob == 0.75
    assert s.vad_stop_secs == 1.4
    assert s.vad_confidence == 0.68
    assert s.vad_start_secs == 0.3
    assert s.vad_min_volume == 0.5
    assert s.allow_barge_in is False
    assert s.user_turn_grace_secs == 1.0


def test_env_overrides_and_validation_for_whisper_and_vad():
    custom = load_settings(
        {
            "CONVERSATION_INTERNAL_TOKEN": TOKEN,
            "WHISPER_INITIAL_PROMPT": "  Contexto propio.  ",
            "WHISPER_NO_SPEECH_PROB": "0.9",
            "VAD_CONFIDENCE": "0.45",
            "VAD_START_SECS": "0.15",
            "VAD_STOP_SECS": "1.6",
            "VAD_MIN_VOLUME": "0.3",
        }
    )
    assert custom.whisper_initial_prompt == "Contexto propio."
    assert custom.whisper_no_speech_prob == 0.9
    assert (custom.vad_confidence, custom.vad_start_secs, custom.vad_stop_secs, custom.vad_min_volume) == (
        0.45,
        0.15,
        1.6,
        0.3,
    )
    # Explicitly empty WHISPER_INITIAL_PROMPT disables the default prompt.
    disabled = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "WHISPER_INITIAL_PROMPT": "   "})
    assert disabled.whisper_initial_prompt is None

    for key, bad in [
        ("WHISPER_NO_SPEECH_PROB", "1.5"),
        ("VAD_CONFIDENCE", "0.01"),
        ("VAD_START_SECS", "5.0"),
        ("VAD_MIN_VOLUME", "-0.1"),
    ]:
        with pytest.raises(ConfigError, match=key):
            load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, key: bad})


def test_model_alias_resolution_for_faster_whisper_and_mlx():
    assert resolve_whisper_model("large-v3", "cuda") == "large-v3"
    assert resolve_whisper_model("large-v3", "cpu") == "large-v3"
    assert resolve_whisper_model("large-v3", "mlx") == "mlx-community/whisper-large-v3-mlx"
    assert resolve_whisper_model("large-v3-turbo", "mlx") == "mlx-community/whisper-large-v3-turbo"
    assert resolve_whisper_model("large-v3-turbo", "cuda") == "deepdml/faster-whisper-large-v3-turbo-ct2"
    assert resolve_whisper_model("org/custom-es-whisper", "mlx") == "org/custom-es-whisper"


def test_accept_segment_keeps_soft_dysarthric_speech_and_drops_silence_hallucinations():
    # Soft single-word answer that Pipecat's default 0.4 / 0.6 filter used to drop:
    assert accept_segment(" tres ", no_speech_prob=0.68, avg_logprob=-0.55, compression_ratio=0.9) == "tres"
    assert accept_segment("listo", no_speech_prob=0.72, avg_logprob=-0.65, compression_ratio=0.8) == "listo"
    # Genuine patient gratitude at low no_speech_prob stays untouched:
    assert accept_segment("Gracias.", no_speech_prob=0.2, avg_logprob=-0.3) == "Gracias."
    # High no_speech_prob (>= 0.75) is dropped:
    assert accept_segment("tres", no_speech_prob=0.78, avg_logprob=-0.5) is None
    # Grey-zone segment with very low token confidence is dropped:
    assert accept_segment("mmm...", no_speech_prob=0.72, avg_logprob=-1.3) is None
    # Repetition hallucination loop is dropped:
    assert accept_segment("sí sí sí sí sí sí sí sí", no_speech_prob=0.1, compression_ratio=2.8) is None
    # Known YouTube/subtitle silence artifacts and exclamation loops are dropped even at low no_speech_prob:
    assert accept_segment("Gracias por ver el vídeo.", no_speech_prob=0.15, avg_logprob=-0.7) is None
    assert accept_segment("¡Suscríbete!", no_speech_prob=0.1, avg_logprob=-0.4) is None
    assert accept_segment("¡Ah! ¡Ah! ¡Ah!", no_speech_prob=0.1, avg_logprob=-0.4) is None
    assert accept_segment("Subtítulos realizados por la comunidad de Amara.org", no_speech_prob=0.5) is None
