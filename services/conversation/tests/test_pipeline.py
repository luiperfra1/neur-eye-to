"""REAL Pipecat pipeline (aggregators, TTS service, transport, serializer) with fake STT/LLM/TTS engines."""

import json

import pytest
from starlette.testclient import TestClient

from app import create_app
from config import Settings
from pipeline import PipecatEngine
from tests.fakes import EID, H, TOKEN, FakeProviders, FakeTTSEngine, create_body

pytestmark = pytest.mark.filterwarnings("ignore")


def make(answers, tts=None, **kw):
    providers = FakeProviders(tts or FakeTTSEngine(), answers, **kw)
    engine = PipecatEngine(Settings(token=TOKEN), providers)
    app = create_app(Settings(token=TOKEN), engine)
    return app, engine, providers


def url(gen=1, conn="c1"):
    return f"/internal/sessions/{EID}/audio?generation={gen}&connectionId={conn}"


def read_until(ws, stop, frames):
    while True:
        m = ws.receive()
        if m["type"] == "websocket.close":
            return False
        if m.get("bytes") is not None:
            frames.append(("bin", len(m["bytes"])))
        else:
            frames.append(("msg", json.loads(m["text"])))
        if stop(frames[-1]):
            return True


def is_msg(kind, **match):
    return lambda f: f[0] == "msg" and f[1]["type"] == kind and all(f[1].get(k) == v for k, v in match.items())


def check_wire(frames):
    """begin -> binaries -> end; clear closes; binaries only inside an open segment."""
    open_ = None
    for kind, body in frames:
        if kind == "bin":
            assert open_ is not None, "orphan binary outside a begin/end segment"
        elif body["type"] == "playback.begin":
            assert open_ is None
            open_ = body["utteranceId"]
        elif body["type"] == "playback.end":
            assert open_ == body["utteranceId"]
            open_ = None
        elif body["type"] == "playback.clear":
            open_ = None


def post(c, path, body):
    return c.post(f"/internal/sessions/{EID}{path}", headers=H, json=body)


def test_real_pipeline_frames_interrupt_and_history():
    tts = FakeTTSEngine()
    answers = [["<think>oculto</think>Hola. ", "Segunda frase."], ["LARGO texto."], ["Tercera."]]
    app, engine, providers = make(answers, tts)
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        frames = []
        with c.websocket_connect(url(), headers=H) as ws:
            read_until(ws, is_msg("media.ready", connectionId="c1"), frames)
            assert frames[0][1]["generation"] == 1
            r = post(c, "/turns", {"requestId": "r1", "turnId": "T1", "generation": 1, "text": "uno"})
            assert r.json()["accepted"] is True
            assert read_until(ws, is_msg("playback.end", turnId="T1"), frames)
            r = post(c, "/turns", {"requestId": "r2", "turnId": "T2", "generation": 1, "text": "dos"})
            assert r.status_code == 200
            read_until(ws, is_msg("playback.begin", turnId="T2"), frames)
            for _ in range(3):
                read_until(ws, lambda f: f[0] == "bin", frames)
            ack = post(c, "/controls", {"requestId": "i1", "generation": 1, "action": "interrupt-output"})
            assert ack.status_code == 200 and ack.json()["action"] == "interrupt-output"
            read_until(ws, is_msg("playback.clear"), frames)
            post(c, "/turns", {"requestId": "r3", "turnId": "T3", "generation": 1, "text": "tres"})
            assert read_until(ws, is_msg("playback.end", turnId="T3"), frames)
            seen = {f[1]["type"] for f in frames if f[0] == "msg" and f[1].get("turnId") == "T3"}
            if "assistant.final" not in seen:
                assert read_until(ws, is_msg("assistant.final", turnId="T3"), frames)
        check_wire(frames)
        messages = [f[1] for f in frames if f[0] == "msg"]
        finals = [m for m in messages if m["type"] == "assistant.final"]
        assert [m["turnId"] for m in finals] == ["T1", "T2", "T3"]
        assert all("oculto" not in m["text"] for m in finals)
        begins = [m for m in messages if m["type"] == "playback.begin"]
        assert [m["turnId"] for m in begins] == ["T1", "T2", "T3"]
        assert [m["type"] for m in messages].index("playback.clear") > [
            m["type"] for m in messages
        ].index("playback.begin")
        # The LLM text of T2 was complete before the output was interrupted, so its pair is confirmed;
        # T3 sees system + both pairs + its own candidate, with the think block stripped.
        last = providers.llms[0].seen[-1]
        assert [m["role"] for m in last] == ["system", "user", "assistant", "user", "assistant", "user"]
        assert [m["content"] for m in last][1::2] == ["uno", "dos", "tres"]
        assert "oculto" not in json.dumps(last)
