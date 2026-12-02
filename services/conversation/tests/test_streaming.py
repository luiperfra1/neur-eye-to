"""Text streaming and interrupted answers over the REAL Pipecat pipeline (fake STT/LLM/TTS engines)."""

import json

import pytest
from starlette.testclient import TestClient

from tests.fakes import EID, H, FakeProviders, FakeTTSEngine, create_body
from tests.test_pipeline import check_wire, is_msg, make, post, read_until, url

pytestmark = pytest.mark.filterwarnings("ignore")

SLOW = 150  # chunks of 20 ms of audio: playback takes seconds while the text takes milliseconds


def types(frames, turn=None):
    return [f[1]["type"] for f in frames if f[0] == "msg" and (turn is None or f[1].get("turnId") == turn)]


def open_session(c, ws_frames, ws):
    read_until(ws, is_msg("media.ready", connectionId="c1"), ws_frames)


def turn(c, rid, tid, text):
    r = post(c, "/turns", {"requestId": rid, "turnId": tid, "generation": 1, "text": text})
    assert r.status_code == 200 and r.json()["accepted"] is True


def test_deltas_arrive_before_the_slow_audio_ends():
    answers = [["Primera frase. ", "Segunda frase. ", "Tercera frase."]]
    app, engine, _ = make(answers, FakeTTSEngine(chunks=SLOW))
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        frames = []
        with c.websocket_connect(url(), headers=H) as ws:
            open_session(c, frames, ws)
            turn(c, "r1", "T1", "uno")
            assert read_until(ws, is_msg("playback.end", turnId="T1"), frames)
            timings = list(engine._state.timings)
        check_wire(frames)
        order = types(frames, "T1")
        end = order.index("playback.end")
        assert order[:end].count("assistant.delta") == 3
        assert order.index("assistant.final") < end  # the text is confirmed while audio still plays
        deltas = [f[1] for f in frames if f[0] == "msg" and f[1]["type"] == "assistant.delta"]
        assert [d["deltaSeq"] for d in deltas] == [1, 2, 3]
        assert all(d["tokenAt"] <= d["emitAt"] for d in deltas)
        assert "".join(d["text"] for d in deltas) == "Primera frase. Segunda frase. Tercera frase."
        # Timings carry identifiers and times, never content.
        assert {t[1] for t in timings} >= {"llm_token", "delta_emit", "final_emit"}
        assert all(isinstance(t[0], str) and isinstance(t[1], str) for t in timings)
        assert not any("frase" in str(x) for t in timings for x in t)


def test_partial_interruption_keeps_text_and_next_turn_has_no_duplicates():
    answers = [["Uno. ", "Dos. ", "Tres. ", "Cuatro. ", "Cinco."], ["Respuesta nueva."]]
    providers = FakeProviders(FakeTTSEngine(chunks=SLOW), answers, llm_gap=0.4)
    from app import create_app
    from config import Settings
    from pipeline import PipecatEngine
    from tests.fakes import TOKEN

    engine = PipecatEngine(Settings(token=TOKEN), providers)
    app = create_app(Settings(token=TOKEN), engine)
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        frames = []
        with c.websocket_connect(url(), headers=H) as ws:
            open_session(c, frames, ws)
            turn(c, "r1", "T1", "uno")
            read_until(ws, is_msg("assistant.delta", turnId="T1", deltaSeq=2), frames)
            ack = post(c, "/controls", {"requestId": "i1", "generation": 1, "action": "interrupt-output"})
            assert ack.status_code == 200
            assert read_until(ws, is_msg("assistant.interrupted", turnId="T1"), frames)
            turn(c, "r2", "T2", "dos")
            assert read_until(ws, is_msg("assistant.final", turnId="T2"), frames)
            assert read_until(ws, is_msg("playback.end", turnId="T2"), frames)
        check_wire(frames)
        msgs = [f[1] for f in frames if f[0] == "msg"]
        t1 = [m for m in msgs if m.get("turnId") == "T1"]
        interrupted = [m for m in t1 if m["type"] == "assistant.interrupted"]
        assert len(interrupted) == 1 and interrupted[0]["textComplete"] is False
        assert not [m for m in t1 if m["type"] == "assistant.final"]  # nothing completed that was never generated
        stop = msgs.index(interrupted[0])
        assert not [m for m in msgs[stop:] if m.get("turnId") == "T1" and m["type"] == "assistant.delta"]
        assert len([m for m in t1 if m["type"] == "assistant.delta"]) < 5
        assert [m["text"] for m in msgs if m["type"] == "assistant.final"] == ["Respuesta nueva."]
        # The next turn's context knows the first answer was cut: one assistant message, no duplicates.
        last = providers.llms[0].seen[-1]
        assistants = [m for m in last if m["role"] == "assistant"]
        assert len(assistants) == 1
        assert "interrump" in assistants[0]["content"].lower()
        assert [m["content"] for m in last if m["role"] == "user"] == ["uno", "dos"]
        assert "Cinco." not in json.dumps(last)


def test_audio_interruption_after_text_finished_keeps_the_full_text():
    answers = [["Hola. ", "Adiós."], ["Otra."]]
    providers = FakeProviders(FakeTTSEngine(chunks=SLOW), answers)
    from app import create_app
    from config import Settings
    from pipeline import PipecatEngine
    from tests.fakes import TOKEN

    engine = PipecatEngine(Settings(token=TOKEN), providers)
    app = create_app(Settings(token=TOKEN), engine)
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        frames = []
        with c.websocket_connect(url(), headers=H) as ws:
            open_session(c, frames, ws)
            turn(c, "r1", "T1", "uno")
            assert read_until(ws, is_msg("assistant.final", turnId="T1"), frames)
            read_until(ws, lambda f: f[0] == "bin", frames)  # audio is still being delivered
            assert post(c, "/controls", {"requestId": "i1", "generation": 1, "action": "interrupt-output"}).status_code == 200
            assert read_until(ws, is_msg("assistant.interrupted", turnId="T1"), frames)
            turn(c, "r2", "T2", "dos")
            assert read_until(ws, is_msg("assistant.final", turnId="T2"), frames)
        msgs = [f[1] for f in frames if f[0] == "msg"]
        interrupted = [m for m in msgs if m["type"] == "assistant.interrupted"]
        assert [(m["turnId"], m["textComplete"]) for m in interrupted] == [("T1", True)]
        assert [m["text"] for m in msgs if m["type"] == "assistant.final"] == ["Hola. Adiós.", "Otra."]
        last = providers.llms[0].seen[-1]
        assistants = [m["content"] for m in last if m["role"] == "assistant"]
        assert len(assistants) == 1 and "Hola. Adiós." in assistants[0]
        assert "interrump" in assistants[0].lower()
