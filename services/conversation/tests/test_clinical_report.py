"""Clinical report narrative: local by default, bounded, and parsed into the allowed sections only."""

import json
from dataclasses import replace

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from app import create_app
from clinical_report import JSON_SCHEMA, SECTIONS, build_messages, parse_sections
from config import ConfigError, Settings, load_settings
from tests.fakes import H, TOKEN, FakeEngine
from tests.test_llm_client import OLLAMA, Backend, ok, providers

pytestmark = pytest.mark.filterwarnings("ignore")

FACTS = {"valoracion": {"resultado": "completa"}, "dominios": [{"variable": 1, "nombre": "Memoria", "suma": "−2"}]}
ANSWER = json.dumps({name: f"Texto de {name}." for name in SECTIONS})


class ReportEngine(FakeEngine):
    def __init__(self, answer=ANSWER, fail=False):
        super().__init__()
        self.answer, self.fail, self.options = answer, fail, []
        self.active_llm = ("gemini", "gemini-3.5-flash-lite")

    async def complete(self, messages, **options):
        self.calls.append(messages)
        self.options.append(options)
        if self.fail:
            raise TimeoutError()
        return self.answer


async def post(app, body):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        return await client.post("/internal/reports/clinical", headers=H, json=body)


async def test_the_report_is_written_locally_by_default_with_its_own_budget():
    engine = ReportEngine()
    app = create_app(Settings(token=TOKEN), engine, prepare=False)
    r = await post(app, {"requestId": "r1", "facts": FACTS, "budgetMs": 90_000})
    assert r.status_code == 200
    data = r.json()
    assert data["sections"] == {name: f"Texto de {name}." for name in SECTIONS}
    assert data["provider"] == "ollama", "local mode never names the remote provider"
    options = engine.options[-1]
    assert options["local_only"] is True and options["uncapped"] is True
    assert options["timeout"] == 90.0 and options["json_schema"] == JSON_SCHEMA
    assert options["max_tokens"] == Settings.report_max_tokens
    # Only the facts reach the model, under an instruction that forbids adding any.
    system, user = engine.calls[-1]
    assert "No añadas datos" in system["content"] and json.loads(user["content"].split("\n", 1)[1]) == FACTS


async def test_active_mode_uses_the_configured_provider_and_off_mode_calls_nothing():
    engine = ReportEngine()
    app = create_app(replace(Settings(token=TOKEN), report_llm="active"), engine, prepare=False)
    r = await post(app, {"requestId": "r2", "facts": FACTS})
    assert r.json()["provider"] == "gemini" and engine.options[-1]["local_only"] is False
    engine = ReportEngine()
    app = create_app(replace(Settings(token=TOKEN), report_llm="off"), engine, prepare=False)
    r = await post(app, {"requestId": "r3", "facts": FACTS})
    assert r.json()["sections"] is None and r.json()["reason"] == "disabled" and not engine.calls


async def test_a_failed_or_unparsable_answer_returns_no_sections_for_the_template_to_cover():
    for engine, reason in ((ReportEngine(fail=True), "model_error"), (ReportEngine(answer="No sé."), "unparsable")):
        app = create_app(Settings(token=TOKEN), engine, prepare=False)
        r = await post(app, {"requestId": "r4", "facts": FACTS})
        assert r.status_code == 200 and r.json()["sections"] is None and r.json()["reason"] == reason


async def test_the_request_is_authenticated_strict_and_bounded():
    app = create_app(Settings(token=TOKEN), ReportEngine(), prepare=False)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        assert (await client.post("/internal/reports/clinical", json={"requestId": "r", "facts": {}})).status_code == 401
        extra = await client.post("/internal/reports/clinical", headers=H, json={"requestId": "r", "facts": {}, "name": "x"})
        assert extra.status_code == 422
    big = {"texto": "x" * 70_000}
    assert (await post(app, {"requestId": "r5", "facts": big})).status_code == 413


def test_parse_keeps_only_model_authored_text_sections():
    fenced = "```json\n" + json.dumps({"sintesis": " Uno. ", "dominios": 3, "evolucion": "No se usa.", "otra": "x"}) + "\n```"
    assert parse_sections(fenced) == {"sintesis": "Uno."}
    assert parse_sections("[]") is None and parse_sections("") is None
    assert build_messages(FACTS)[0]["role"] == "system"


def test_report_mode_is_validated():
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN}).report_llm == "local"
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "REPORT_LLM": "active"}).report_llm == "active"
    with pytest.raises(ConfigError):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "REPORT_LLM": "gemini"})


async def test_local_only_never_reaches_gemini_and_may_outlast_the_turn_timeout():
    backend = Backend(ollama=lambda body: ok(ANSWER), gemini=lambda body: ok("remoto"))
    p = providers(backend, replace(OLLAMA, turn_timeout_secs=5.0), gemini=True)
    text = await p.complete([{"role": "user", "content": "x"}], local_only=True, uncapped=True, timeout=120.0, max_tokens=1500)
    assert text == ANSWER and backend.hosts() == ["ollama"]
    host, body, timeout = backend.seen[0]
    assert body["max_tokens"] == 1500 and body["model"] == OLLAMA.ollama_model
    assert timeout.get("read", 0) > 5.0, "the report budget is not cut to the conversational turn timeout"
