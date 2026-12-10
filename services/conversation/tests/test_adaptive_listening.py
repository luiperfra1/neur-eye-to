"""Adaptive listening: closed questions end the turn after a shorter silence; open ones keep the long wait."""

import asyncio

import numpy as np
import pytest
from pipecat.audio.vad.vad_analyzer import VADParams, VADState

from config import ConfigError, Settings, load_settings
from tests.fakes import TOKEN
from vad_limiter import AdaptiveSpeechTimeoutUserTurnStopStrategy, BoundedVADAnalyzer

pytestmark = pytest.mark.filterwarnings("ignore")


def test_short_question_defaults_and_they_never_exceed_the_open_wait():
    s = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN})
    assert (s.vad_stop_secs, s.vad_stop_secs_short) == (1.4, 0.9)
    assert (s.user_turn_grace_secs, s.user_turn_grace_short_secs) == (1.0, 0.5)
    tuned = load_settings(
        {"CONVERSATION_INTERNAL_TOKEN": TOKEN, "VAD_STOP_SECS_SHORT": "0.7", "PROTOCOL_USER_TURN_GRACE_SHORT_MS": "400"}
    )
    assert (tuned.vad_stop_secs_short, tuned.user_turn_grace_short_secs) == (0.7, 0.4)
    # Lowering the open wait below the short default pulls the short one down with it.
    low = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "VAD_STOP_SECS": "0.6", "PROTOCOL_USER_TURN_GRACE_MS": "300"})
    assert (low.vad_stop_secs_short, low.user_turn_grace_short_secs) == (0.6, 0.3)
    with pytest.raises(ConfigError):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "VAD_STOP_SECS_SHORT": "9"})


class ScriptedVAD:
    """Stands in for Silero: returns the queued states and records every parameter change."""

    def __init__(self, states):
        self.states = list(states)
        self.sample_rate = 16000
        self.params = VADParams(stop_secs=1.4)
        self.changes = []

    def set_params(self, params):
        self.params = params
        self.changes.append(params.stop_secs)

    async def analyze_audio(self, _buf):
        return self.states.pop(0) if self.states else VADState.QUIET


async def test_stop_secs_follows_the_question_only_while_quiet():
    inner = ScriptedVAD([VADState.QUIET, VADState.SPEAKING, VADState.STOPPING, VADState.QUIET, VADState.QUIET])
    stop = [0.9]
    vad = BoundedVADAnalyzer(inner, get_limit=lambda: 0, get_stop_secs=lambda: stop[0])
    await vad.analyze_audio(b"")  # quiet: a closed question shortens the silence
    assert inner.changes == [0.9]
    await vad.analyze_audio(b"")  # quiet before this frame → SPEAKING
    stop[0] = 1.4  # the next question is open, but the person is mid-answer
    await vad.analyze_audio(b"")  # speaking: never touched
    await vad.analyze_audio(b"")  # stopping: never touched
    assert inner.changes == [0.9] and inner.params.stop_secs == 0.9
    await vad.analyze_audio(b"")  # quiet again → applied now
    assert inner.changes == [0.9, 1.4]
    await vad.analyze_audio(b"")  # unchanged question: no redundant reset
    assert inner.changes == [0.9, 1.4]


async def test_stop_secs_waits_for_the_sample_rate():
    inner = ScriptedVAD([VADState.QUIET])
    inner.sample_rate = 0
    vad = BoundedVADAnalyzer(inner, get_limit=lambda: 0, get_stop_secs=lambda: 0.9)
    await vad.analyze_audio(b"")
    assert inner.changes == []


async def test_the_real_silero_analyzer_accepts_the_change():
    from pipecat.audio.vad.silero import SileroVADAnalyzer

    silero = SileroVADAnalyzer(sample_rate=16000, params=VADParams(stop_secs=1.4))
    silero.set_sample_rate(16000)
    vad = BoundedVADAnalyzer(silero, get_limit=lambda: 0, get_stop_secs=lambda: 0.9)
    frame = np.zeros(silero.num_frames_required(), dtype=np.int16).tobytes()
    assert await vad.analyze_audio(frame) == VADState.QUIET
    assert silero.params.stop_secs == 0.9
    assert silero._vad_stop_frames == round(0.9 / (silero.num_frames_required() / 16000))


async def test_the_grace_is_read_each_time_the_timer_is_armed():
    grace = [0.5]
    strategy = AdaptiveSpeechTimeoutUserTurnStopStrategy(get_timeout=lambda: grace[0], wait_for_transcript=True)
    armed = []

    class Tasks:
        def create_task(self, coro, name):
            armed.append(strategy._user_speech_timeout)
            coro.close()
            return asyncio.get_running_loop().create_future()

        async def cancel_task(self, task):
            task.cancel()

    strategy._user_speech_timeout_task = None
    strategy._task_manager = Tasks()  # what `setup()` installs in pipecat 1.17
    await strategy._restart_user_speech_timer()
    grace[0] = 1.0
    await strategy._restart_user_speech_timer()
    assert armed == [0.5, 1.0]


def test_the_pipecat_hook_still_exists():
    from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy

    assert callable(getattr(SpeechTimeoutUserTurnStopStrategy, "_restart_user_speech_timer", None))
    assert "_user_speech_timeout" in SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.7).__dict__


def test_mlx_whisper_is_warmed_with_the_resolved_model(monkeypatch):
    import sys
    import types

    import stt_factory

    calls = []
    fake = types.ModuleType("mlx_whisper")
    fake.transcribe = lambda audio, **kw: calls.append((len(audio), kw)) or {"segments": []}
    monkeypatch.setitem(sys.modules, "mlx_whisper", fake)
    monkeypatch.setattr(stt_factory.platform, "system", lambda: "Darwin")
    stt_factory.warm_stt(Settings(token=TOKEN, whisper_device="mlx", whisper_model="large-v3-turbo"))
    assert calls == [
        (16000, {"path_or_hf_repo": "mlx-community/whisper-large-v3-turbo", "language": "es", "temperature": 0.0, "verbose": None})
    ]


async def test_each_question_sets_the_turn_end_and_a_supportive_phrase_keeps_it():
    from httpx import ASGITransport, AsyncClient

    from app import create_app
    from tests.fakes import EID, H, FakeEngine, create_body

    app = create_app(Settings(token=TOKEN), FakeEngine(), prepare=False)
    manager = app.state.manager
    await manager.prepare()
    body = create_body()
    body["promptBundle"]["protocol"] = {"mode": "protocol", "id": "urjc-actividad01"}
    path = f"/internal/sessions/{EID}/speak"

    def speak(rid, **extra):
        return {"requestId": rid, "generation": 1, "utteranceId": f"u-{rid}", "promptId": "F0.1.dolor",
                "executionId": EID, "visitId": "v1", "taskEpoch": 0, "text": "Del 0 al 5…", **extra}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        await client.post("/internal/sessions", headers=H, json=body)
        _, state = manager.open_media(EID, 1, "c1")
        state.ready = True
        assert state.quick_turn is False  # unknown question: the long wait
        await client.post(path, headers=H, json=speak("1", answerLength="short", quickTurn=True))
        assert state.quick_turn is True
        await client.post(path, headers=H, json=speak("2"))  # supportive phrase: no answer length
        assert state.quick_turn is True
        await client.post(path, headers=H, json=speak("3", answerLength="short"))  # memory question: no flag
        assert state.quick_turn is False
    await manager.shutdown()


def test_numeric_settings_ignore_inline_comments_like_the_env_example():
    s = load_settings(
        {
            "CONVERSATION_INTERNAL_TOKEN": TOKEN,
            "VAD_STOP_SECS_SHORT": "0.8   # silencio corto",
            "OLLAMA_KEEPALIVE_SECS": "120 # ping",
            "WHISPER_MODEL": "large-v3  # más preciso",
        }
    )
    assert (s.vad_stop_secs_short, s.ollama_keepalive_secs, s.whisper_model) == (0.8, 120, "large-v3")
    with pytest.raises(ConfigError):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "VAD_STOP_SECS_SHORT": "rápido"})
