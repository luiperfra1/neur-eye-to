import asyncio
import json
import time

import pytest
from httpx import ASGITransport, AsyncClient

from app import create_app
from config import ConfigError, Settings, load_settings
from instance import INSTANCE_ID
from phonon_tts_service import PhononTTSService, TTSCancelTimeout
from session_state import MediaState
from think_filter import ThinkFilter
from tests.fakes import FakeEngine

TOKEN = "t" * 40
SECRET_PHRASE = "frase-secreta-del-paciente"
EID = "11111111-1111-1111-1111-111111111111"
H = {"Authorization": f"Bearer {TOKEN}"}


def bundle():
    return {
        "version": "1",
        "instructions": [{"name": "base", "content": "Eres un entrevistador."}],
        "protocol": {},
        "authorizedContext": {"difficulties": [], "adaptations": []},
        "session": {},
    }


@pytest.fixture
async def client():
    engine = FakeEngine()
    app = create_app(Settings(token=TOKEN), engine, prepare=False)
    await app.state.manager.prepare()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        c.engine = engine
        yield c


def chunks(text, size):
    f = ThinkFilter()
    out = "".join(f.feed(text[i : i + size]) for i in range(0, len(text), size))
    return out + f.flush()


@pytest.mark.parametrize("size", [1, 2, 3, 5, 100])
def test_think_filter_split_tags(size):
    assert chunks("Hola <think>razono\nmucho</think>mundo", size) == "Hola mundo"
    assert chunks("a <think>sin cierre", size) == "a "
    assert chunks("x < y <t", size) == "x < y <t"


def test_config_requires_token():
    with pytest.raises(ConfigError):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": "short"})
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN}).token == TOKEN


@pytest.mark.parametrize("name", ["VAD_STOP_SECS", "PROTOCOL_USER_TURN_GRACE_MS"])
@pytest.mark.parametrize("value", ["abc", "", "nan", "inf", "-1", "999999"])
def test_config_rejects_invalid_turn_timing(name, value):
    with pytest.raises(ConfigError, match=name):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, name: value})


def test_config_turn_timing_units():
    s = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "VAD_STOP_SECS": "0.5", "PROTOCOL_USER_TURN_GRACE_MS": "1500"})
    assert (s.vad_stop_secs, s.user_turn_grace_secs) == (0.5, 1.5)


def test_config_tts_cancel_timeout():
    s = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "TTS_CANCEL_TIMEOUT_SECS": "6.5"})
    assert s.tts_cancel_timeout_secs == 6.5 and s.cancel_timeout_secs == 7.5


async def test_auth_required(client):
    r = await client.post("/internal/sessions", json={})
    assert r.status_code == 401
    assert (await client.get("/health/ready")).status_code == 200


async def test_strict_schema_and_flow(client):
    bad = await client.post("/internal/sessions", headers=H, json={"x": 1})
    assert bad.status_code == 422
    r = await client.post(
        "/internal/sessions", headers=H, json={"evaluationId": EID, "generation": 1, "promptBundle": bundle()}
    )
    assert r.json() == {"ready": True, "generation": 1, "instanceId": INSTANCE_ID}
    t = {"requestId": "t1", "turnId": "t1", "generation": 1, "text": SECRET_PHRASE}
    first = await client.post(f"/internal/sessions/{EID}/turns", headers=H, json=t)
    again = await client.post(f"/internal/sessions/{EID}/turns", headers=H, json=t)
    assert first.json() == again.json() and len(client.engine.calls) == 1
    stale = await client.post(f"/internal/sessions/{EID}/turns", headers=H, json={**t, "requestId": "t2", "generation": 0})
    assert stale.status_code == 409 and stale.json() == {"code": "STALE_GENERATION"}


async def test_controls_idempotent_and_fenced(client):
    await client.post("/internal/sessions", headers=H, json={"evaluationId": EID, "generation": 1, "promptBundle": bundle()})
    c = {"requestId": "c1", "generation": 1, "action": "pause"}
    a = await client.post(f"/internal/sessions/{EID}/controls", headers=H, json=c)
    b = await client.post(f"/internal/sessions/{EID}/controls", headers=H, json=c)
    assert a.json() == b.json() == {"requestId": "c1", "generation": 1, "action": "pause", "ack": True}
    assert client.engine.cancelled == 1
    r = await client.post(f"/internal/sessions/{EID}/controls", headers=H, json={**c, "requestId": "c2", "generation": 2, "action": "resume"})
    assert r.status_code == 200
    old = await client.post(f"/internal/sessions/{EID}/controls", headers=H, json={**c, "requestId": "c3"})
    assert old.status_code == 409
    miss = await client.post("/internal/sessions/zzz/controls", headers=H, json=c)
    assert miss.status_code == 404 and miss.json() == {"code": "CONTINUITY_LOST"}


async def test_no_secrets_in_logs(client, capsys):
    from loguru import logger

    lines = []
    sink = logger.add(lines.append)
    await client.post("/internal/sessions", headers=H, json={"evaluationId": EID, "generation": 1, "promptBundle": bundle()})
    await client.post(f"/internal/sessions/{EID}/turns", headers=H, json={"requestId": "t1", "turnId": "t1", "generation": 1, "text": SECRET_PHRASE})
    logger.remove(sink)
    text = "".join(map(str, lines)) + capsys.readouterr().out
    assert SECRET_PHRASE not in text and TOKEN not in text


async def test_serializer_contract():
    from serializer import RawPCMSerializer

    state = MediaState(EID, 3)
    s = RawPCMSerializer(state)
    assert await s.deserialize(b"\x00") is None  # odd length
    assert await s.deserialize(b"\x00" * 70000) is None
    assert (await s.deserialize(b"\x00\x00" * 320)).sample_rate == 16000
    stale = json.dumps({"version": 1, "generation": 2, "type": "playback.drained", "utteranceId": "u1"})
    assert await s.deserialize(stale) is None
    assert await s.deserialize("{not json") is None


class FakeStream:
    sample_rate = 24000

    def __init__(self, mode):
        self.mode = mode

    def __enter__(self):
        return self

    def __exit__(self, *a):
        FakeStream.exited = True
        return False

    def __iter__(self):
        import numpy as np

        if self.mode == "fail":
            yield np.zeros(10, dtype="float32")
            raise RuntimeError("boom")
        for _ in range(10_000):
            time.sleep(0.005)
            yield np.zeros(240, dtype="float32")


class FakeTTS:
    voices = ["v"]

    def __init__(self, mode):
        self.mode = mode

    def stream(self, text, voice=None):
        return FakeStream(self.mode)


async def collect(tts, limit=None):
    frames = []
    gen = tts.run_tts("hola", "ctx")
    try:
        async for f in gen:
            frames.append(f)
            if limit and len(frames) >= limit:
                break
    finally:
        await gen.aclose()
    return frames


async def test_tts_error_is_not_success():
    frames = await collect(PhononTTSService(FakeTTS("fail")))
    assert type(frames[-1]).__name__ == "ErrorFrame"


async def test_tts_cancellation_stops_producer():
    FakeStream.exited = False
    tts = PhononTTSService(FakeTTS("long"))
    await collect(tts, limit=3)
    assert FakeStream.exited and not tts.unhealthy


def test_phonon_voice_is_selected_by_name():
    tts = PhononTTSService(FakeTTS("ok"), 0, voice_name="Nerea")
    assert tts._voice == "Nerea"


def test_config_vad_max_speech_limits():
    s = load_settings(
        {
            "CONVERSATION_INTERNAL_TOKEN": TOKEN,
            "VAD_MAX_SPEECH_SHORT_SECS": "6.5",
            "VAD_MAX_SPEECH_OPEN_SECS": "14.0",
        }
    )
    assert (s.vad_max_speech_short_secs, s.vad_max_speech_open_secs) == (6.5, 14.0)


async def test_bounded_vad_caps_continuous_noise_and_enforces_cooldown():
    from pipecat.audio.vad.vad_analyzer import VADState
    from vad_limiter import BoundedVADAnalyzer

    class AlwaysSpeakingVAD:
        async def analyze_audio(self, _buf: bytes) -> VADState:
            return VADState.SPEAKING

    now = [0.0]
    limit = [8.0]
    vad = BoundedVADAnalyzer(AlwaysSpeakingVAD(), get_limit=lambda: limit[0], cooldown_secs=1.5, clock=lambda: now[0])
    assert await vad.analyze_audio(b"\x00\x00") == VADState.SPEAKING
    now[0] = 7.9
    assert await vad.analyze_audio(b"\x00\x00") == VADState.SPEAKING
    # At 8.0 s continuous speech/noise, VAD forces native QUIET to trigger transcription.
    now[0] = 8.0
    assert await vad.analyze_audio(b"\x00\x00") == VADState.QUIET
    # During cooldown, persistent background noise stays QUIET so the turn closes cleanly.
    now[0] = 9.0
    assert await vad.analyze_audio(b"\x00\x00") == VADState.QUIET
    # After cooldown expires, new speech is detected normally.
    now[0] = 9.6
    assert await vad.analyze_audio(b"\x00\x00") == VADState.SPEAKING
