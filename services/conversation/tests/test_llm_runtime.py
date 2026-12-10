"""Switching between Gemini and a local Ollama model at run time, with a transparent pull of missing models."""

import asyncio
import json
from dataclasses import replace

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from app import create_app
from config import Settings
from llm_runtime import LlmSwitcher, OllamaAdmin, Preference, native_url, pull_status, same_model
from pipeline import RealProviders
from tests.fakes import H, TOKEN, FakeEngine

pytestmark = pytest.mark.filterwarnings("ignore")


class FakeOllama:
    """Ollama's native API (/api/tags, /api/pull) and its OpenAI-compatible chat, in memory."""

    def __init__(self, installed=("qwen3.5:9b",), fail_pull=None, reachable=True):
        self.installed = list(installed)
        self.fail_pull = fail_pull
        self.reachable = reachable
        self.pulls: list[str] = []
        self.chats: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if not self.reachable:
            raise httpx.ConnectError("refused", request=request)
        path = request.url.path
        if path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": n} for n in self.installed]})
        if path == "/api/pull":
            model = json.loads(request.content)["model"]
            self.pulls.append(model)
            if self.fail_pull:
                lines = [{"status": "pulling manifest"}, {"error": self.fail_pull}]
            else:
                lines = [
                    {"status": "pulling manifest"},
                    {"status": "downloading", "digest": "sha256:a", "total": 1000, "completed": 400},
                    {"status": "downloading", "digest": "sha256:a", "total": 1000, "completed": 1000},
                    {"status": "success"},
                ]
                self.installed.append(model if ":" in model else f"{model}:latest")
            return httpx.Response(200, content="\n".join(json.dumps(x) for x in lines).encode())
        if path.endswith("/chat/completions"):
            self.chats.append(json.loads(request.content)["model"])
            return httpx.Response(200, json={
                "id": "x", "object": "chat.completion", "created": 0, "model": "m",
                "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}],
            })
        return httpx.Response(404)


def test_names_and_urls():
    assert native_url("http://127.0.0.1:11434/v1") == "http://127.0.0.1:11434"
    assert native_url("http://ollama:11434/v1/") == "http://ollama:11434"
    assert same_model("llama3.2", "llama3.2:latest")
    assert same_model("qwen3.5:9b", "qwen3.5:9b")
    assert not same_model("qwen3.5:9b", "qwen3.5:27b")


async def test_a_missing_model_is_pulled_then_activated_and_the_choice_is_saved(tmp_path):
    ollama = FakeOllama()
    activated = []

    async def activate(provider, model):
        activated.append((provider, model))

    switcher = LlmSwitcher(OllamaAdmin("http://ollama/v1", httpx.MockTransport(ollama)), Preference(str(tmp_path)), activate)
    switcher.start("ollama", "llama3.2")
    with pytest.raises(RuntimeError):
        switcher.start("ollama", "otro")  # one switch at a time
    await switcher.job.task
    assert ollama.pulls == ["llama3.2"]
    assert activated == [("ollama", "llama3.2")]
    assert switcher.job.public()["state"] == "idle"
    assert Preference(str(tmp_path)).load() == {"provider": "ollama", "ollamaModel": "llama3.2"}

    # Installed already: no pull.
    switcher.start("ollama", "qwen3.5:9b")
    await switcher.job.task
    assert ollama.pulls == ["llama3.2"]


async def test_progress_is_reported_while_pulling(tmp_path):
    seen = []
    admin = OllamaAdmin("http://ollama/v1", httpx.MockTransport(FakeOllama(installed=())))
    await admin.pull("m:1", lambda status, done, total: seen.append((status, done, total)))
    assert ("downloading", 400, 1000) in seen and seen[-1][0] == "success"


async def test_a_failed_pull_or_an_unreachable_ollama_changes_nothing(tmp_path):
    activated = []

    async def activate(provider, model):
        activated.append((provider, model))

    failing = LlmSwitcher(OllamaAdmin("http://ollama/v1", httpx.MockTransport(FakeOllama(installed=(), fail_pull="file does not exist"))), Preference(str(tmp_path)), activate)
    failing.start("ollama", "nope:1b")
    await failing.job.task
    assert failing.job.public()["state"] == "error" and "file does not exist" in failing.job.public()["error"]
    assert activated == [] and Preference(str(tmp_path)).load() is None

    down = LlmSwitcher(OllamaAdmin("http://ollama/v1", httpx.MockTransport(FakeOllama(reachable=False))), Preference(str(tmp_path)), activate)
    down.start("ollama", "qwen3.5:9b")
    await down.job.task
    assert "Ollama no responde" in down.job.public()["error"]
    # Gemini does not need Ollama to be switched on: it only loses its local fallback, and says so.
    down.start("gemini", "qwen3.5:9b")
    await down.job.task
    assert activated == [("gemini", "qwen3.5:9b")]
    assert "sin él, Gemini no tiene respaldo" in down.job.public()["warning"]


async def test_real_providers_switch_save_and_restore_the_choice(tmp_path):
    ollama = FakeOllama()
    settings = replace(Settings(token=TOKEN), ollama_base_url="http://ollama/v1", ollama_model="qwen3.5:9b", state_dir=str(tmp_path))

    def build():
        p = RealProviders(settings, http_client=httpx.AsyncClient(transport=httpx.MockTransport(ollama)))
        p._switcher.admin = OllamaAdmin(settings.ollama_base_url, httpx.MockTransport(ollama))
        return p

    p = build()
    p._client = p._new_client("http://ollama/v1", "ollama")
    p.select_llm("ollama", "llama3.2")
    await p._switcher.job.task
    status = await p.llm_status()
    assert status["active"] == {"provider": "ollama", "model": "llama3.2"}
    assert status["localModel"] == "llama3.2" and status["localInstalled"] is True
    assert "llama3.2" in ollama.chats, "the new model is warmed once active"
    assert await p.complete([{"role": "user", "content": "hola"}]) == "ok"
    assert ollama.chats[-1] == "llama3.2"
    await p.close()

    # Gemini without a key in the environment: refused, the current model stays.
    p.select_llm("gemini", "llama3.2")
    await p._switcher.job.task
    assert "GEMINI_API_KEY" in (await p.llm_status())["job"]["error"]
    assert p.active_llm == ("ollama", "llama3.2")
    await p.close()

    # After a restart the saved choice wins over the environment.
    restarted = build()
    restarted._apply_preference()
    assert restarted.active_llm == ("ollama", "llama3.2") and restarted.local_model == "llama3.2"


async def test_routes_need_the_token_and_a_switchable_engine():
    app = create_app(Settings(token=TOKEN), FakeEngine(), prepare=False)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/internal/llm")).status_code == 401
        assert (await client.get("/internal/llm", headers=H)).status_code == 501
        bad = await client.put("/internal/llm", headers=H, json={"provider": "otro", "ollamaModel": "x"})
        assert bad.status_code == 422
        bad_name = await client.put("/internal/llm", headers=H, json={"provider": "ollama", "ollamaModel": "rm -rf /"})
        assert bad_name.status_code == 422


def test_pull_status_is_reported_in_spanish():
    assert pull_status("pulling manifest") == "Preparando la descarga"
    assert pull_status("pulling 6a0746a1ec1a") == "Descargando el modelo"
    assert pull_status("verifying sha256 digest") == "Comprobando la descarga"
    assert pull_status("writing manifest") == "Instalando el modelo"
    assert pull_status("success") == "Modelo instalado"
    assert pull_status("something new") == ""
