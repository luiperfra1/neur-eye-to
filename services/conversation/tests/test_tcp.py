"""Real Uvicorn + real TCP WebSocket + the real Pipecat pipeline (fake STT/LLM/TTS providers).
Starlette's TestClient hides disconnect bugs because it cancels the ASGI task on exit."""

import asyncio
import json
import socket

import httpx
import pytest
import uvicorn
import websockets
from loguru import logger

from app import create_app
from config import Settings
from pipeline import PipecatEngine
from tests.fakes import EID, H, TOKEN, FakeProviders, FakeTTSEngine, create_body

pytestmark = pytest.mark.filterwarnings("ignore")
CANARY = "CANARIO-PRIVADO-REVISION"


class Live:
    def __init__(self, answers=("Respuesta.",), stt_text="hola por voz"):
        self.providers = FakeProviders(FakeTTSEngine(), [list(answers)], stt_text=stt_text)
        self.engine = PipecatEngine(Settings(token=TOKEN), self.providers)
        self.app = create_app(Settings(token=TOKEN), self.engine)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.server = uvicorn.Server(uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="warning"))

    async def __aenter__(self):
        self.task = asyncio.create_task(self.server.serve())
        async with asyncio.timeout(10):
            while not self.server.started:
                await asyncio.sleep(0.02)
        self.http = httpx.AsyncClient(base_url=f"http://127.0.0.1:{self.port}", headers={"Authorization": f"Bearer {TOKEN}"})
        return self

    async def __aexit__(self, *exc):
        await self.http.aclose()
        self.server.should_exit = True
        await asyncio.wait_for(self.task, 15)

    def ws(self, conn, generation=1):
        return websockets.connect(
            f"ws://127.0.0.1:{self.port}/internal/sessions/{EID}/audio?generation={generation}&connectionId={conn}",
            additional_headers={"Authorization": f"Bearer {TOKEN}"},
        )

    async def detach(self, conn, generation=1):
        return await self.http.post(
            f"/internal/sessions/{EID}/media/detach",
            json={"requestId": f"d-{conn}", "generation": generation, "connectionId": conn},
        )


async def until(ws, kind, timeout=10):
    async with asyncio.timeout(timeout):
        while True:
            m = await ws.recv()
            if isinstance(m, str) and json.loads(m)["type"] == kind:
                return json.loads(m)


async def speak(ws):
    await ws.send(b"\x01\x00" * 320)
    return await until(ws, "patient.transcript")


async def test_disconnect_releases_the_worker_and_reopen_works():
    async with Live() as live:
        assert (await live.http.post("/internal/sessions", json=create_body())).status_code == 200
        async with live.ws("one") as ws:
            await until(ws, "media.ready")
        # No detach call: the dropped socket alone must free the worker. Poll the observable state.
        async with asyncio.timeout(10):
            while live.app.state.manager.session.media is not None:
                await asyncio.sleep(0.02)
        assert live.engine._runner_task is None
        async with live.ws("two") as ws:
            assert (await until(ws, "media.ready"))["connectionId"] == "two"


async def test_explicit_detach_is_confirmed_and_repeatable_without_ending_the_evaluation():
    async with Live() as live:
        await live.http.post("/internal/sessions", json=create_body())
        for i in range(3):
            conn = f"c{i}"
            async with live.ws(conn) as ws:
                await until(ws, "media.ready")
                ack = await live.detach(conn)
                assert ack.status_code == 200 and ack.json()["connectionId"] == conn
                # The ACK is a proof: nothing remains held and the next connection is accepted at once.
                assert live.app.state.manager.session.media is None
        session = live.app.state.manager.session
        assert not session.stopped and not session.paused
        # Idempotent, and an old connection's detach never touches a newer one.
        async with live.ws("fresh") as ws:
            await until(ws, "media.ready")
            assert (await live.detach("c0")).status_code == 200
            assert live.app.state.manager.session.media is not None
            await speak(ws)


async def test_ids_are_unique_across_connections_in_the_same_generation():
    async with Live() as live:
        await live.http.post("/internal/sessions", json=create_body())
        seen = []
        for conn in ("a", "b"):
            async with live.ws(conn) as ws:
                await until(ws, "media.ready")
                transcript = await speak(ws)
                final = await until(ws, "assistant.final")
                begin = await until(ws, "playback.begin")
                seen.append((transcript["eventId"], transcript["turnId"], final["eventId"], begin["utteranceId"]))
            await live.detach(conn)
        assert len(set(seen[0]) & set(seen[1])) == 0
        assert all(len(v) <= 80 for row in seen for v in row)


async def test_canaries_and_token_never_reach_any_log_sink(capfd):
    async with Live(answers=(f"{CANARY} respuesta.",), stt_text=f"{CANARY} paciente") as live:
        await live.http.post("/internal/sessions", json=create_body())
        async with live.ws("a") as ws:
            await until(ws, "media.ready")
            await speak(ws)
            await until(ws, "playback.end")
        # Third-party emitters that print content, as Whisper and the TTS service do in DEBUG/WARNING.
        third = logger.patch(lambda r: r.update(name="pipecat.services.whisper.stt"))
        third.debug("Transcription: {}", CANARY)
        third.warning("provider said: {}", CANARY)
        third.opt(exception=ValueError(CANARY)).error("failed {}", CANARY)
        await live.detach("a")
    out = capfd.readouterr()
    text = out.out + out.err
    assert CANARY not in text and TOKEN not in text
    assert "details withheld" in text  # the warning survives, only without content
