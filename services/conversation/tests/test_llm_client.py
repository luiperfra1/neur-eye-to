"""LLM client: per-call deadlines, no SDK retries, parameter fallback, Gemini→Ollama failover and Ollama keepalive."""

import asyncio
import json
from dataclasses import replace

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from app import create_app
from config import ConfigError, Settings, load_settings
from pipeline import RealProviders
from protocol_classifier import parse_proposal, proposal_schema
from tests.fakes import EID, H, TOKEN, FakeEngine, create_body

pytestmark = pytest.mark.filterwarnings("ignore")
ALLOWED = {"F0.3.dia.b01": "Dice un día", "F0.3.dia.b03": "No sabe"}
MSGS = [{"role": "user", "content": "hola"}]


def ok(content="Hola."):
    return httpx.Response(
        200,
        json={
            "id": "x", "object": "chat.completion", "created": 0, "model": "m",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
        },
    )


class Backend:
    """Records every request by host and answers with the handler of that host."""

    def __init__(self, **handlers):
        self.handlers, self.seen = handlers, []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.seen.append((request.url.host, body, dict(request.extensions.get("timeout") or {})))
        return self.handlers[request.url.host](body)

    def hosts(self):
        return [host for host, _, _ in self.seen]


def providers(backend: Backend, settings: Settings, *, gemini: bool = False) -> RealProviders:
    p = RealProviders(settings, http_client=httpx.AsyncClient(transport=httpx.MockTransport(backend)))
    if gemini:
        p._active_provider, p._active_model = "gemini", "gemini-3.5-flash-lite"
        p._client = p._new_client("http://gemini/v1", "k")
    else:
        p._client = p._new_client("http://ollama/v1", "ollama")
    return p


OLLAMA = replace(Settings(token=TOKEN), llm_model="qwen3.5:9b", ollama_base_url="http://ollama/v1", ollama_model="qwen3.5:9b")


async def test_a_rejected_reasoning_parameter_is_dropped_alone_and_remembered():
    def ollama(body):
        if "reasoning_effort" in body:
            return httpx.Response(400, json={"error": {"message": "unknown field reasoning_effort"}})
        return ok("{}")

    backend = Backend(ollama=ollama)
    p = providers(backend, OLLAMA)
    schema = proposal_schema(ALLOWED)
    assert await p.complete(MSGS, json_schema=schema) == "{}"
    first, retry = backend.seen[0][1], backend.seen[1][1]
    assert first["reasoning_effort"] == "none" and first["response_format"]["type"] == "json_schema"
    # Only the blamed parameter goes: structured output is kept.
    assert "reasoning_effort" not in retry and retry["response_format"]["type"] == "json_schema"
    await p.complete(MSGS, json_schema=schema)
    assert len(backend.seen) == 3 and "reasoning_effort" not in backend.seen[2][1]


async def test_a_rejected_schema_degrades_to_json_object_and_keeps_reasoning_control():
    def ollama(body):
        if body.get("response_format", {}).get("type") == "json_schema":
            return httpx.Response(400, json={"error": {"message": "response_format json_schema not supported"}})
        return ok("{}")

    backend = Backend(ollama=ollama)
    p = providers(backend, OLLAMA)
    await p.complete(MSGS, json_schema=proposal_schema(ALLOWED))
    retry = backend.seen[1][1]
    assert retry["response_format"] == {"type": "json_object"} and retry["reasoning_effort"] == "none"
    await p.complete(MSGS, json_schema=proposal_schema(ALLOWED))
    assert backend.seen[2][1]["response_format"] == {"type": "json_object"}


async def test_a_request_the_backend_always_rejects_still_fails_after_bounded_retries():
    backend = Backend(ollama=lambda body: httpx.Response(400, json={"error": {"message": "bad messages"}}))
    p = providers(backend, OLLAMA)
    from openai import BadRequestError

    with pytest.raises(BadRequestError):
        await p.complete(MSGS, json_schema=proposal_schema(ALLOWED))
    # with reasoning → without reasoning → json_object → no format, then it gives up.
    assert len(backend.seen) == 4
    assert p._no_extra_body == set() and p._json_ceiling == {}  # nothing is remembered from a failure


async def test_the_call_is_bounded_by_the_budget_and_never_retried_by_the_sdk():
    backend = Backend(ollama=lambda body: httpx.Response(503, json={"error": {"message": "busy"}}))
    p = providers(backend, OLLAMA)
    with pytest.raises(Exception):
        await p.complete(MSGS, timeout=2.5)
    assert len(backend.seen) == 1  # the OpenAI SDK would have retried twice
    timeout = backend.seen[0][2]
    assert 0 < timeout["read"] <= 2.5


GEMINI = replace(OLLAMA, llm_provider="gemini", gemini_cooldown_secs=60)


async def test_a_gemini_outage_falls_back_to_ollama_and_pauses_gemini():
    backend = Backend(gemini=lambda body: httpx.Response(429, json={"error": {"message": "quota"}}), ollama=lambda body: ok("Local."))
    p = providers(backend, GEMINI, gemini=True)
    assert await p.complete(MSGS, timeout=5) == "Local."
    assert backend.hosts() == ["gemini", "ollama"]
    assert backend.seen[1][1]["model"] == "qwen3.5:9b"
    # While paused, Gemini is not even tried.
    assert await p.complete(MSGS, timeout=5) == "Local."
    assert backend.hosts() == ["gemini", "ollama", "ollama"]
    # After the pause, Gemini is primary again.
    p._gemini_paused_until = 0.0
    backend.handlers["gemini"] = lambda body: ok("Nube.")
    assert await p.complete(MSGS, timeout=5) == "Nube."
    await p.close()


async def test_a_gemini_request_error_is_not_an_outage():
    backend = Backend(gemini=lambda body: httpx.Response(400, json={"error": {"message": "bad messages"}}), ollama=lambda body: ok())
    p = providers(backend, GEMINI, gemini=True)
    with pytest.raises(Exception):
        await p.complete(MSGS, timeout=5)
    assert "ollama" not in backend.hosts()
    assert p._gemini_paused_until == 0.0


async def test_no_fallback_when_the_budget_is_already_spent():
    backend = Backend(gemini=lambda body: httpx.Response(503, json={}), ollama=lambda body: ok())
    p = providers(backend, GEMINI, gemini=True)
    with pytest.raises(Exception):
        await p.complete(MSGS, timeout=0.5)
    assert backend.hosts() == ["gemini"]


async def test_keepalive_pings_an_idle_ollama_and_stops_on_close():
    backend = Backend(ollama=lambda body: ok("."))
    p = providers(backend, OLLAMA)
    task = asyncio.create_task(p._keepalive(0.2))
    await asyncio.sleep(0.45)
    pings = [body for _, body, _ in backend.seen]
    assert pings and all(body["max_tokens"] == 1 for body in pings)
    p._keepalive_task = task
    await p.close()
    assert task.done()


async def test_keepalive_does_not_ping_a_gemini_primary():
    backend = Backend(gemini=lambda body: ok(), ollama=lambda body: ok())
    p = providers(backend, GEMINI, gemini=True)
    task = asyncio.create_task(p._keepalive(0.1))
    await asyncio.sleep(0.2)
    task.cancel()
    assert backend.seen == []


def test_keepalive_and_cooldown_settings_are_validated():
    s = load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN})
    assert s.ollama_keepalive_secs == 240 and s.gemini_cooldown_secs == 60
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "OLLAMA_KEEPALIVE_SECS": "0"}).ollama_keepalive_secs == 0
    with pytest.raises(ConfigError):
        load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "OLLAMA_KEEPALIVE_SECS": "5"})


def test_the_schema_constrains_codes_to_the_step_and_matches_the_parser():
    schema = proposal_schema(ALLOWED, natural=True)
    assert schema["additionalProperties"] is False and set(schema["required"]) == set(schema["properties"])
    codes = schema["properties"]["answerCode"]["anyOf"][0]["enum"]
    assert codes == sorted(ALLOWED)
    assert "reply" not in proposal_schema(ALLOWED)["properties"]
    assert proposal_schema({})["properties"]["answerCode"] == {"type": "null"}
    # Any object the schema allows is a valid contract for the parser.
    sample = {"intent": "answer", "answerCode": "F0.3.dia.b01", "numericValue": None, "needsReview": False,
              "act": "none", "candidate": "valid", "reply": None}
    assert parse_proposal(json.dumps(sample), set(ALLOWED))["status"] == "ok"


class RecordingEngine(FakeEngine):
    def __init__(self, answer):
        super().__init__()
        self.answer, self.options = answer, []

    async def complete(self, messages, **options):
        self.options.append(options)
        return self.answer


async def test_endpoints_pass_the_schema_and_nodes_budget_to_the_engine():
    proposal = json.dumps({"intent": "answer", "answerCode": "F0.3.dia.b01", "numericValue": None,
                           "needsReview": False, "act": "none", "candidate": "valid"})
    engine = RecordingEngine(proposal)
    app = create_app(Settings(token=TOKEN), engine, prepare=False)
    await app.state.manager.prepare()
    body = create_body()
    body["promptBundle"]["protocol"] = {"mode": "protocol", "id": "urjc-actividad01"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        assert (await client.post("/internal/sessions", headers=H, json=body)).status_code == 200
        common = {"requestId": "c1", "generation": 1, "executionId": "x1"}
        ref = {"visitId": "v1", "taskEpoch": 0}
        r = await client.post(
            f"/internal/sessions/{EID}/classify",
            headers=H,
            json={**common, **ref, "transcriptId": "t1", "taskId": "F0.3.dia", "question": "¿Qué día es hoy?",
                  "allowedAnswers": ALLOWED, "text": "lunes", "budgetMs": 4000},
        )
        assert r.status_code == 200 and r.json()["answerCode"] == "F0.3.dia.b01"
        classify = engine.options[-1]
        assert classify["timeout"] == 4.0 and classify["json_schema"] == proposal_schema(ALLOWED)
        engine.answer = "Vamos con la siguiente."
        r = await client.post(f"/internal/sessions/{EID}/bridge", headers=H,
                              json={**common, "requestId": "b1", "nextQuestion": "¿Cómo se encuentra?", "budgetMs": 2500})
        assert r.status_code == 200 and engine.options[-1]["timeout"] == 2.5
        r = await client.post(f"/internal/sessions/{EID}/assist", headers=H,
                              json={**common, **ref, "requestId": "a1", "instruction": "Dígame qué día es hoy.", "text": "¿qué?"})
        assert r.status_code == 200 and engine.options[-1]["timeout"] is None
