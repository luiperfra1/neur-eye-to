"""Real Pipecat pipeline in protocol mode: one logical turn, no free LLM reply."""

import pytest
from starlette.testclient import TestClient

from app import create_app
from config import Settings
from pipeline import PipecatEngine
from tests.fakes import EID, H, TOKEN, FakeProviders, FakeTTSEngine, create_body
from tests.test_pipeline import is_msg, read_until, url

pytestmark = pytest.mark.filterwarnings("ignore")


def protocol_session(c):
    body = create_body()
    body["promptBundle"]["protocol"] = {"mode": "protocol", "id": "urjc-actividad01"}
    assert c.post("/internal/sessions", headers=H, json=body).status_code == 200


def test_one_aggregated_transcript_per_turn_and_the_free_llm_stays_silent():
    providers = FakeProviders(FakeTTSEngine(), [["no debe hablar"]], stt_text="Listo, ya he puesto las sillas")
    settings = Settings(token=TOKEN, user_turn_grace_secs=0.05)
    app = create_app(settings, PipecatEngine(settings, providers))
    with TestClient(app) as c:
        protocol_session(c)
        frames: list = []
        with c.websocket_connect(url(), headers=H) as ws:
            read_until(ws, is_msg("media.ready", connectionId="c1"), frames)
            ws.send_bytes(b"\x01\x00" * 320)
            assert read_until(ws, is_msg("patient.transcript"), frames)
        transcripts = [f[1] for f in frames if f[0] == "msg" and f[1]["type"] == "patient.transcript"]
        assert len(transcripts) == 1
        assert transcripts[0]["text"] == "Listo, ya he puesto las sillas"
        assert not providers.llms[0].seen, "the model must not answer a protocol turn on its own"
        assert not any(f[0] == "msg" and f[1]["type"].startswith("assistant.") for f in frames)


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("Gracias, sigamos con otra cosa.", "Gracias, sigamos con otra cosa."),
        ("Vamos con calma", "Vamos con calma."),
        ("Muy bien", None),
        ("Mi nombre es Marta.", None),
        ("Recuerde que son cuatro personas.", None),
        ("Responda que no tiene dolor.", None),
        ("¿Y cómo está?", None),
        ("Bien. Ahora la siguiente.", None),
        ("<think>x</think>Vale.", None),
        ("Mira https://x.org", None),
        ('{"transition":"hola"}', None),
        (" ".join(["palabra"] * 19) + ".", None),
    ],
)
def test_narrator_output_is_one_short_plain_sentence_or_discarded(raw, expected):
    from protocol_bridge import parse_transition

    assert parse_transition(raw) == expected


def test_assist_reply_is_validated():
    from protocol_assist import parse_reply

    assert parse_reply("Claro, tiene que subir las sillas a la mesa.\n Cuando termine, dígame listo.") is not None
    assert parse_reply("<think>x</think> hola") is None
    assert parse_reply("Mire https://x.com") is None
    assert parse_reply("palabra " * 60) is None
    assert parse_reply("") is None
