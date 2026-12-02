"""Fake providers for the real Pipecat pipeline and a fake engine for manager-level tests."""

import asyncio
import threading

import numpy as np
from pipecat.frames.frames import (
    Frame,
    InputAudioRawFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    TranscriptionFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from phonon_tts_service import PhononTTSService
from pipeline import EngineStopError, NotSupportedError

TOKEN = "t" * 40
EID = "11111111-1111-1111-1111-111111111111"
H = {"Authorization": f"Bearer {TOKEN}"}


def bundle(system="Eres un entrevistador."):
    return {
        "version": "1",
        "instructions": [{"name": "base", "content": system}],
        "protocol": {"mode": "simulation"},
        "authorizedContext": {"difficulties": [], "adaptations": []},
        "session": {"status": "active"},
    }


def create_body(eid=EID, generation=1, system="Eres un entrevistador."):
    return {"evaluationId": eid, "generation": generation, "promptBundle": bundle(system)}


class FakeEngine:
    """Manager-level engine: complete() can wait on an Event the test never releases."""

    def __init__(self):
        self.calls, self.cancelled, self.submitted, self.interrupted = [], 0, [], 0
        self.unhealthy = False
        self.on_unhealthy = None
        self.gate: asyncio.Event | None = None
        self.entered = asyncio.Event()
        self.fail_cancel = False
        self.supports_interrupt = True

    async def prepare(self): ...

    async def complete(self, messages):
        self.calls.append(messages)
        self.entered.set()
        if self.gate is not None:
            await self.gate.wait()
        return "respuesta"

    async def run_pipeline(self, websocket, state, context): ...

    async def submit_text(self, text, turn_id):
        self.submitted.append((text, turn_id))

    async def speak(self, state, utterance_id, text):
        self.spoken = [*getattr(self, 'spoken', []), (utterance_id, text)]

    async def interrupt_output(self, state):
        if not self.supports_interrupt:
            raise NotSupportedError
        self.interrupted += 1

    async def cancel(self):
        self.cancelled += 1
        if self.fail_cancel:
            raise EngineStopError("stuck")


class FakeStream:
    sample_rate = 24000

    def __init__(self, owner, text):
        self.owner, self.text = owner, text

    def __enter__(self):
        self.owner.opened += 1
        return self

    def __exit__(self, *a):
        self.owner.closed += 1
        return False

    def __iter__(self):
        count = self.owner.long if "LARGO" in self.text else self.owner.chunks
        for _ in range(count):
            if self.owner.block.is_set():
                self.owner.entered.set()
                threading.Event().wait()  # a stuck native call: nothing can interrupt it
            self.owner.pace.wait(0.002)
            yield np.full(self.owner.chunk_samples, 0.1, dtype="float32")


class FakeTTSEngine:
    voices = ["v"]

    def __init__(self, chunks=20, chunk_samples=480, rate=24000, long=2000):
        self.chunks, self.chunk_samples, self.long = chunks, chunk_samples, long
        self.block, self.entered, self.pace = threading.Event(), threading.Event(), threading.Event()
        self.opened = self.closed = 0
        self.rate = rate

    def stream(self, text, voice=None):
        s = FakeStream(self, text)
        s.sample_rate = self.rate
        return s


class FakeSTT(FrameProcessor):
    """Emits one final transcript when the first PCM arrives (no model, no VAD)."""

    def __init__(self, text="hola por voz"):
        super().__init__()
        self.text, self.sent = text, False

    async def process_frame(self, frame: Frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame):
            if not self.sent:
                self.sent = True
                # What a real VAD + Whisper would produce for one utterance of PCM.
                await self.push_frame(VADUserStartedSpeakingFrame(start_secs=0.0, timestamp=0.0))
                await self.push_frame(TranscriptionFrame(text=self.text, user_id="u", timestamp="t", finalized=True))
                await self.push_frame(VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=0.0))
            return
        await self.push_frame(frame, direction)


class FakeLLM(FrameProcessor):
    def __init__(self, answers, gap=0.0):
        super().__init__()
        self.answers, self.seen, self.gap = answers, [], gap

    async def process_frame(self, frame: Frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame) and direction == FrameDirection.DOWNSTREAM:
            self.seen.append([dict(m) for m in frame.context.messages])
            answer = self.answers[min(len(self.seen) - 1, len(self.answers) - 1)]
            await self.push_frame(LLMFullResponseStartFrame())
            for piece in answer:
                await self.push_frame(LLMTextFrame(piece))
                if self.gap:
                    await asyncio.sleep(self.gap)  # a model that really produces tokens over time
            await self.push_frame(LLMFullResponseEndFrame())
            return
        await self.push_frame(frame, direction)


class FakeProviders:
    def __init__(self, tts_engine, answers, stt_text="hola por voz", fail=None, llm_gap=0.0):
        self.llm_gap = llm_gap
        self.tts_engine, self.answers, self.stt_text, self.fail = tts_engine, answers, stt_text, fail
        self.llms: list[FakeLLM] = []
        self.tts_services: list[PhononTTSService] = []

    async def prepare(self): ...

    async def complete(self, messages):
        return "texto"

    async def stt(self):
        if self.fail == "stt":
            raise RuntimeError("no model")
        return FakeSTT(self.stt_text)

    def llm(self):
        llm = FakeLLM(self.answers, self.llm_gap)
        self.llms.append(llm)
        return llm

    def tts(self, on_unhealthy):
        tts = PhononTTSService(self.tts_engine, 0, 24000, 0.5, on_unhealthy=on_unhealthy)
        self.tts_services.append(tts)
        return tts

    def vad(self):
        return None
