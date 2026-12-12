"""Strict contract of the private API shared with the Node coordinator."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

OPAQUE_ID = r"^[A-Za-z0-9_.:-]{1,80}$"


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PromptModule(Strict):
    name: str = Field(max_length=40)
    content: str = Field(max_length=20000)


class AuthorizedContext(Strict):
    difficulties: list[str] = Field(max_length=5)
    adaptations: list[str] = Field(max_length=4)


class PromptBundle(Strict):
    version: str
    instructions: list[PromptModule] = Field(min_length=1, max_length=10)
    protocol: dict[str, Any]
    authorizedContext: AuthorizedContext
    session: dict[str, Any]


class CreateSession(Strict):
    evaluationId: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    generation: int = Field(ge=0, le=1_000_000)
    promptBundle: PromptBundle
    configSnapshot: dict[str, Any] = Field(default_factory=dict)


class Control(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    action: Literal["pause", "resume", "stop", "interrupt-output"]


class DetachMedia(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    connectionId: str = Field(pattern=OPAQUE_ID)


class Turn(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    turnId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    text: str = Field(min_length=1, max_length=4000)


class SpeakUtterance(Strict):
    """Scripted speech chosen by Node from the protocol definition. Never free text from the browser."""

    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    utteranceId: str = Field(pattern=OPAQUE_ID)
    promptId: str = Field(pattern=OPAQUE_ID)
    executionId: str = Field(pattern=OPAQUE_ID)
    visitId: str = Field(pattern=OPAQUE_ID)
    taskEpoch: int = Field(ge=0, le=1_000_000)
    text: str = Field(min_length=1, max_length=1200)
    answerLength: Literal["short", "open"] | None = None
    # Closed question answered without searching for it: the turn may end after a shorter silence.
    quickTurn: bool | None = None


class HistoryTurn(Strict):
    role: Literal["assistant", "patient"]
    text: str = Field(min_length=1, max_length=800)


class ClassifyAnswer(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    transcriptId: str = Field(pattern=OPAQUE_ID)
    executionId: str = Field(pattern=OPAQUE_ID)
    visitId: str = Field(pattern=OPAQUE_ID)
    taskEpoch: int = Field(ge=0, le=1_000_000)
    taskId: str = Field(pattern=OPAQUE_ID)
    question: str = Field(min_length=1, max_length=1200)
    allowedAnswers: dict[str, str] = Field(max_length=16)
    facts: dict[str, str] = Field(default_factory=dict, max_length=6)
    text: str = Field(min_length=1, max_length=2000)
    # Unified natural mode (`strictMode: false`): classify AND propose a natural spoken reply in one LLM call.
    natural: bool = False
    assistantName: str | None = Field(default=None, max_length=80)
    protocolTitle: str | None = Field(default=None, max_length=200)
    stepTitle: str | None = Field(default=None, max_length=200)
    stepType: Literal["motor", "question", "pain"] | None = None
    memoryQuestion: bool = False
    history: list[HistoryTurn] = Field(default_factory=list, max_length=8)
    # How long Node waits for this answer: the model call is bounded to it so no orphan inference outlives the turn.
    budgetMs: int | None = Field(default=None, ge=100, le=60_000)


class BridgeRequest(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    executionId: str = Field(pattern=OPAQUE_ID)
    nextQuestion: str = Field(min_length=1, max_length=600)
    natural: bool = False
    previousQuestion: str | None = Field(default=None, max_length=1200)
    patientAnswer: str | None = Field(default=None, max_length=1000)
    memoryQuestion: bool = False
    # How long Node waits for this answer: the model call is bounded to it so no orphan inference outlives the turn.
    budgetMs: int | None = Field(default=None, ge=100, le=60_000)


class AssistRequest(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    executionId: str = Field(pattern=OPAQUE_ID)
    visitId: str = Field(pattern=OPAQUE_ID)
    taskEpoch: int = Field(ge=0, le=1_000_000)
    instruction: str = Field(min_length=1, max_length=1200)
    text: str = Field(min_length=1, max_length=2000)
    # The person already answered the question: only the aside is replied to, nothing is re-asked or confirmed.
    aside: bool = False
    # True when strictMode is false: allows natural, empathetic multi-turn conversation before returning to the step.
    natural: bool = False
    assistantName: str | None = Field(default=None, max_length=80)
    protocolTitle: str | None = Field(default=None, max_length=200)
    stepTitle: str | None = Field(default=None, max_length=200)
    stepType: Literal["motor", "question", "pain"] | None = None
    memoryQuestion: bool = False
    history: list[HistoryTurn] = Field(default_factory=list, max_length=8)
    # How long Node waits for this answer: the model call is bounded to it so no orphan inference outlives the turn.
    budgetMs: int | None = Field(default=None, ge=100, le=60_000)


class ClinicalReportRequest(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    # De-identified findings computed by Node's rules; the size is checked again on its JSON form.
    facts: dict[str, Any]
    budgetMs: int | None = Field(default=None, ge=1000, le=600_000)


class TtsPaceRequest(Strict):
    durationDelta: float = Field(ge=-1.0, le=1.5)


class LlmSelection(Strict):
    provider: Literal["gemini", "ollama"]
    ollamaModel: str = Field(min_length=1, max_length=180, pattern=r"^[A-Za-z0-9][A-Za-z0-9._\-/]{0,120}(:[A-Za-z0-9._\-]{1,60})?$")


class VoiceProfileRequest(Strict):
    requestId: str = Field(pattern=OPAQUE_ID)
    generation: int = Field(ge=0, le=1_000_000)
    action: Literal["reset"]


class TrackSpan(Strict):
    startMs: int = Field(ge=0, le=86_400_000)
    endMs: int = Field(ge=0, le=86_400_000)


class TrackRequest(Strict):
    """What to cut from a session recording: the channel and, for the microphone, the spans to keep."""

    track: Literal["patient", "other", "assistant"]
    # Recording time of the spans that are the patient's voice (uncertain and unjudged speech included).
    patient: list[TrackSpan] = Field(default_factory=list, max_length=20_000)


class DrainedMessage(Strict):
    version: Literal[1]
    generation: int
    type: Literal["playback.drained"]
    utteranceId: str = Field(pattern=OPAQUE_ID)


# Python -> Node events on the private WebSocket. Must match `internalEvent` in server/conversation/wire.ts.
OUTBOUND_TYPES = frozenset(
    {
        "media.ready",
        "patient.transcript",
        "patient.speech_stopped",
        "assistant.final",
        "assistant.state",
        "assistant.delta",
        "assistant.interrupted",
        "playback.begin",
        "playback.end",
        "playback.clear",
        "service.error",
        "patient.voice_segment",
        "voice.profile",
    }
)
