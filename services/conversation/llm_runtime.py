"""Switching the conversation model between Gemini and a local Ollama model at run time.

The choice made in Configuración is kept in `<state_dir>/llm.json` and outlives restarts. A local model that is
not installed is pulled from Ollama first (with progress), so switching is transparent: the active model only
changes once the new one is ready, and a failed pull leaves everything as it was.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx
from loguru import logger

# Ollama model names: «qwen3.5:9b», «llama3.2», «hf.co/org/model:tag».
MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\-/]{0,120}(:[A-Za-z0-9._\-]{1,60})?$")
PROVIDERS = ("gemini", "ollama")


def native_url(openai_base_url: str) -> str:
    """Ollama's own API lives beside its OpenAI-compatible /v1."""
    return re.sub(r"/v1/?$", "", openai_base_url.rstrip("/"))


def same_model(wanted: str, installed: str) -> bool:
    """«llama3.2» is installed as «llama3.2:latest»."""
    return installed == wanted or (":" not in wanted and installed == f"{wanted}:latest")


def pull_status(status: str) -> str:
    """Ollama's pull progress ("pulling manifest", "pulling <digest>", …) in the app's language."""
    if status == "pulling manifest":
        return "Preparando la descarga"
    if status.startswith(("pulling ", "downloading")):
        return "Descargando el modelo"
    if status.startswith("verifying"):
        return "Comprobando la descarga"
    if status in ("writing manifest", "removing any unused layers", "removing unused layers"):
        return "Instalando el modelo"
    if status == "success":
        return "Modelo instalado"
    return ""


class OllamaAdmin:
    def __init__(self, openai_base_url: str, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.base = native_url(openai_base_url)
        self._transport = transport

    def _client(self, timeout: float | None) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=self.base, timeout=timeout, transport=self._transport)

    async def installed(self) -> list[str]:
        async with self._client(5.0) as client:
            response = await client.get("/api/tags")
            response.raise_for_status()
            return sorted(str(m.get("name", "")) for m in response.json().get("models", []) if m.get("name"))

    async def pull(self, model: str, progress: Callable[[str, int | None, int | None], None]) -> None:
        """Streams Ollama's pull; raises on an error line or a failed request."""
        async with self._client(None) as client:
            async with client.stream("POST", "/api/pull", json={"model": model, "stream": True}) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode(errors="replace")[:200]
                    raise RuntimeError(f"pull {response.status_code}: {body}")
                async for line in response.aiter_lines():
                    if not line.strip():
                        continue
                    event = json.loads(line)
                    if event.get("error"):
                        raise RuntimeError(str(event["error"])[:200])
                    progress(str(event.get("status", "")), event.get("completed"), event.get("total"))


@dataclass
class Job:
    state: str = "idle"  # idle | checking | pulling | switching | error
    provider: str | None = None
    model: str | None = None
    status: str = ""
    completed: int | None = None
    total: int | None = None
    error: str | None = None
    # A problem that did not stop the switch (Gemini chosen while Ollama, its fallback, is unreachable).
    warning: str | None = None
    started_at: float = 0.0
    task: asyncio.Task[None] | None = field(default=None, repr=False)

    def public(self) -> dict[str, Any]:
        percent = round(100 * self.completed / self.total) if self.completed is not None and self.total else None
        return {
            "state": self.state,
            "provider": self.provider,
            "model": self.model,
            "status": self.status,
            "percent": percent,
            "error": self.error,
            "warning": self.warning,
        }


class Preference:
    """The provider and local model chosen in Configuración, stored as JSON in the service's state folder."""

    def __init__(self, state_dir: str) -> None:
        self.path = os.path.join(state_dir, "llm.json") if state_dir else ""

    def load(self) -> dict[str, str] | None:
        if not self.path or not os.path.exists(self.path):
            return None
        try:
            with open(self.path, encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            logger.warning("LLM preference unreadable: {}", self.path)
            return None
        provider, model = data.get("provider"), data.get("ollamaModel")
        if provider not in PROVIDERS or not isinstance(model, str) or not MODEL_NAME.fullmatch(model):
            return None
        return {"provider": provider, "ollamaModel": model}

    def save(self, provider: str, ollama_model: str) -> None:
        if not self.path:
            return
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = f"{self.path}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"provider": provider, "ollamaModel": ollama_model, "savedAt": int(time.time())}, fh)
        os.replace(tmp, self.path)


class LlmSwitcher:
    """Runs one switch at a time. `ensure_ready` checks (and pulls) the local model; `activate` swaps the client."""

    def __init__(
        self,
        admin: OllamaAdmin,
        preference: Preference,
        activate: Callable[[str, str], Awaitable[None]],
    ) -> None:
        self.admin = admin
        self.preference = preference
        self._activate = activate
        self.job = Job()

    @property
    def busy(self) -> bool:
        return self.job.task is not None and not self.job.task.done()

    def start(self, provider: str, ollama_model: str) -> None:
        if provider not in PROVIDERS:
            raise ValueError("provider")
        if not MODEL_NAME.fullmatch(ollama_model):
            raise ValueError("model")
        if self.busy:
            raise RuntimeError("busy")
        self.job = Job(state="checking", provider=provider, model=ollama_model, started_at=time.monotonic())
        self.job.task = asyncio.create_task(self._run(self.job, provider, ollama_model), name="llm-switch")

    def start_background_check(self, model: str, on_ready: Callable[[str], Awaitable[None]]) -> None:
        """At startup: pulls the chosen local model if it is missing. Changes nothing else and saves nothing."""
        if self.busy or not MODEL_NAME.fullmatch(model):
            return
        self.job = Job(state="checking", provider=None, model=model, started_at=time.monotonic())

        async def run(job: Job) -> None:
            try:
                await self.ensure_local(job, model)
                await on_ready(model)
                job.state, job.status = "idle", "Listo"
            except asyncio.CancelledError:
                raise
            except Exception as error:
                job.state, job.error = "error", str(error)[:200] or type(error).__name__
                logger.warning("Local model check failed: {}", job.error)

        self.job.task = asyncio.create_task(run(self.job), name="llm-startup-check")

    async def _run(self, job: Job, provider: str, ollama_model: str) -> None:
        try:
            # The local model is needed either way: Gemini's fallback and, by default, the report writer.
            # With Gemini chosen, an unreachable Ollama is a warning, not a reason to refuse.
            try:
                await self.ensure_local(job, ollama_model)
            except Exception as error:
                if provider != "gemini":
                    raise
                job.warning = f"El modelo local no está disponible ({str(error)[:160]}): sin él, Gemini no tiene respaldo."
            job.state, job.status = "switching", "Activando el modelo"
            await self._activate(provider, ollama_model)
            self.preference.save(provider, ollama_model)
            job.state, job.status = "idle", "Listo"
            logger.info("LLM switched: provider={} local_model={}", provider, ollama_model)
        except asyncio.CancelledError:
            job.state, job.error = "error", "cancelled"
            raise
        except Exception as error:
            job.state = "error"
            job.error = str(error)[:200] or type(error).__name__
            logger.warning("LLM switch failed: {}", job.error)

    async def ensure_local(self, job: Job, model: str) -> None:
        job.state, job.status = "checking", "Comprobando los modelos instalados en Ollama"
        try:
            installed = await self.admin.installed()
        except (httpx.HTTPError, ValueError) as error:
            raise RuntimeError(f"Ollama no responde en {self.admin.base} ({type(error).__name__})") from error
        if any(same_model(model, name) for name in installed):
            return
        job.state, job.status = "pulling", "Descargando el modelo"

        def progress(status: str, completed: int | None, total: int | None) -> None:
            job.status = pull_status(status) or job.status
            if total:
                job.completed, job.total = completed or 0, total

        await self.admin.pull(model, progress)

    async def close(self) -> None:
        task = self.job.task
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
