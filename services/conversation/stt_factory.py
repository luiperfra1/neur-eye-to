"""STT per platform. The model is shared; every pipeline gets its own processor.

faster-whisper (CPU/CUDA) is cached by model+device+compute_type. MLX is only reachable through the
explicit `mlx` device on macOS. There is no silent CUDA→CPU fallback: a failed load is an error.
"""

from __future__ import annotations

import asyncio
import platform
import threading
import time
from collections.abc import AsyncGenerator, Callable
from typing import Any, cast

import numpy as np
from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, InputAudioRawFrame, TranscriptionFrame, VADUserStoppedSpeakingFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.whisper.stt import WhisperSTTService, WhisperSTTServiceMLX
from pipecat.transcriptions.language import Language
from pipecat.utils.time import time_now_iso8601
from pipecat.utils.types import assert_given, require_given
from typing_extensions import override

from config import Settings
from speaker_voice import VoiceLink, measure_voice
from speech_features import SpeechMeter, analyze_segment
from whisper_tuning import accept_segment, has_speech_energy, resolve_whisper_model

ModelKey = tuple[str, str, str]  # model, device, compute_type


class SttConfigError(RuntimeError):
    pass


class ModelCache:
    """Heavy model objects by key. Loads run under a lock; callers must not block the event loop."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._models: dict[ModelKey, Any] = {}

    def get(self, key: ModelKey, loader: Callable[[], Any]) -> Any:
        with self._lock:
            if key not in self._models:
                self._models[key] = loader()
            return self._models[key]

    async def aget(self, key: ModelKey, loader: Callable[[], Any]) -> Any:
        return await asyncio.to_thread(self.get, key, loader)

    def clear(self) -> None:
        with self._lock:
            self._models.clear()


def _faster_whisper_loader(name: str, device: str, compute_type: str) -> Callable[[], Any]:
    def load() -> Any:
        from faster_whisper import WhisperModel

        return WhisperModel(name, device=device, compute_type=compute_type)

    return load


class SpeechMeasuring:
    """Mixin for the segmented Whisper services: each segment is also measured (numbers only, see
    speech_features) and, with SPEAKER_SEPARATION, judged as the patient's voice or another one (speaker_voice),
    before its transcript leaves the service.

    The time of each VAD stop is kept by segment number, so the measures of a segment can be placed on one
    clock (pauses between segments, time to start answering), together with how many samples of this connection
    had arrived by then: the segment's place in the audio stream, which the browser aligns with its recording.
    Relies on pipecat 1.17's segment numbering (`_segment_count` at the stop, `_transcribing_segment` while
    `run_stt` runs), verified in that version; without it the timing is simply left out."""

    meter: SpeechMeter | None = None
    voice: VoiceLink | None = None

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        if isinstance(frame, InputAudioRawFrame):
            self.__dict__["_samples"] = self.__dict__.get("_samples", 0) + len(frame.audio) // 2
        elif isinstance(frame, VADUserStoppedSpeakingFrame) and (self.meter is not None or self.voice is not None):
            stops: dict[int, tuple[float, int]] = self.__dict__.setdefault("_speech_stops", {})
            number = getattr(self, "_segment_count", None)
            if isinstance(number, int):
                stops[number] = (time.monotonic(), int(self.__dict__.get("_samples", 0)))
                for old in [k for k in stops if k < number - 8]:
                    del stops[old]
        await super().process_frame(frame, direction)  # type: ignore[misc]

    def _measure_task(self, audio_float: np.ndarray) -> asyncio.Task[Any] | None:
        meter, voice = self.meter, self.voice
        embedder = voice.profile.embedder if voice is not None else None
        if (meter is None or not meter.measures) and embedder is None:
            return None
        pad = float(getattr(self, "_trailing_silence_secs", 0.0) or 0.0)
        cfg = voice.profile.config if voice is not None else None

        def work() -> tuple[Any, Any]:
            measure = analyze_segment(audio_float, pad_s=pad) if meter is not None and meter.measures else None
            sample = None
            if embedder is not None and cfg is not None:
                try:
                    sample = measure_voice(
                        embedder, audio_float, pad_s=pad, window_s=cfg.window_secs, hop_s=cfg.hop_secs, split_s=cfg.split_secs
                    )
                except Exception as error:  # whose voice it was is never worth losing the transcript
                    logger.warning("voice embedding failed: {}", type(error).__name__)
            return measure, sample

        return asyncio.create_task(asyncio.to_thread(work))

    async def _report_measure(self, task: asyncio.Task[Any] | None, *, transcribed: bool, logprobs: list[float]) -> None:
        meter, voice = self.meter, self.voice
        if task is None or (meter is None and voice is None):
            return
        try:
            measure, sample = await task
        except Exception as error:  # a measurement problem never touches the transcript
            logger.warning("speech measure failed: {}", type(error).__name__)
            return
        number = getattr(self, "_transcribing_segment", None)
        stops: dict[int, tuple[float, int]] = self.__dict__.get("_speech_stops", {})
        stop = stops.pop(number, None) if isinstance(number, int) else None
        stop_at = stop[0] if stop else None
        speaker = None
        if voice is not None and sample is not None and stop is not None and isinstance(number, int):
            # The segment ends where the stream stood at the VAD stop; it began its real length earlier.
            end_ms = int(round(stop[1] * 1000 / 16000))
            start_ms = max(0, end_ms - int(round(sample.duration_s * 1000)))
            onset = stop_at - sample.duration_s + sample.lead_s if stop_at is not None else None
            eligible = meter.answering(onset) if meter is not None else True
            speaker = voice.observe(sample, number, start_ms, end_ms, eligible=eligible)
        if meter is not None:
            meter.add(measure, stop_at=stop_at, transcribed=transcribed, logprobs=logprobs, speaker=speaker)


def _logprob(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if np.isfinite(number) else None


class SharedWhisperSTT(SpeechMeasuring, WhisperSTTService):
    """pipecat 1.17 calls `_load()` from `WhisperSTTService.__init__` (verified in the installed
    version); here it takes the model from the cache instead of building a new one. Audio buffers
    live in each processor instance, never in the shared model.

    Overrides `run_stt` so decoding disables cross-window conditioning (avoiding loops) and applies
    dysarthria-friendly `no_speech_prob` + `avg_logprob` filtering instead of Pipecat's strict 0.4 cut.
    """

    cache: ModelCache = ModelCache()
    loader_factory: Callable[[str, str, str], Callable[[], Any]] = staticmethod(_faster_whisper_loader)

    def _load(self) -> None:
        key = (str(self._settings.model), self._device, self._compute_type)
        self._model = self.cache.get(key, self.loader_factory(*key))
        unsupported = self._unsupported_language()
        if unsupported:
            raise ValueError(unsupported)

    @override
    async def run_stt(self, audio: bytes) -> AsyncGenerator[Frame, None]:
        if not self._model:
            yield ErrorFrame("Whisper model not available")
            return

        await self.start_processing_metrics()
        audio_float = np.frombuffer(audio, dtype=np.int16).astype(np.float32) / 32768.0
        duration_secs = len(audio_float) / 16000.0
        audio_rms = float(np.sqrt(np.mean(audio_float * audio_float))) if len(audio_float) else 0.0
        audio_peak = float(np.max(np.abs(audio_float))) if len(audio_float) else 0.0
        if not has_speech_energy(audio_rms, audio_peak, duration_secs):
            await self.stop_processing_metrics()
            return
        measuring = self._measure_task(audio_float)
        language = cast("Language | None", assert_given(self._settings.language))
        model = self._model
        hotwords = assert_given(self._settings.hotwords)
        initial_prompt = assert_given(self._settings.initial_prompt)
        threshold = assert_given(self._settings.no_speech_prob)
        no_speech_threshold = threshold if threshold is not None else 0.75

        def transcribe() -> list[Any]:
            segments, _ = model.transcribe(
                audio_float,
                language=language,
                hotwords=hotwords,
                initial_prompt=initial_prompt,
                temperature=0.0,
                condition_on_previous_text=False,
                no_speech_threshold=no_speech_threshold,
            )
            return list(segments)

        segments = await asyncio.to_thread(transcribe)
        parts: list[str] = []
        logprobs: list[float] = []
        for segment in segments:
            kept = accept_segment(
                getattr(segment, "text", ""),
                no_speech_prob=float(getattr(segment, "no_speech_prob", 0.0)),
                avg_logprob=getattr(segment, "avg_logprob", None),
                compression_ratio=getattr(segment, "compression_ratio", None),
                no_speech_threshold=no_speech_threshold,
                audio_rms=audio_rms,
                duration_secs=duration_secs,
            )
            if kept:
                parts.append(kept)
                lp = _logprob(getattr(segment, "avg_logprob", None))
                if lp is not None:
                    logprobs.append(lp)

        await self.stop_processing_metrics()

        text = " ".join(parts).strip()
        # Measured before the transcript leaves, so the turn that reports it carries its measures too.
        await self._report_measure(measuring, transcribed=bool(text), logprobs=logprobs)
        if text:
            await self._handle_transcription(text, True, language)
            logger.debug(f"Transcription: [{text}]")
            yield TranscriptionFrame(
                text,
                self._user_id,
                time_now_iso8601(),
                language,
            )


class PromptedWhisperSTTMLX(SpeechMeasuring, WhisperSTTServiceMLX):
    """MLX Whisper processor that forwards `initial_prompt`, `condition_on_previous_text=False`,
    and dysarthria-friendly `no_speech_prob` filtering to `mlx_whisper.transcribe`."""

    def __init__(self, *, initial_prompt: str | None = None, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._initial_prompt = initial_prompt

    @override
    async def run_stt(self, audio: bytes) -> AsyncGenerator[Frame, None]:
        try:
            import mlx_whisper

            await self.start_processing_metrics()
            audio_float = np.frombuffer(audio, dtype=np.int16).astype(np.float32) / 32768.0
            duration_secs = len(audio_float) / 16000.0
            audio_rms = float(np.sqrt(np.mean(audio_float * audio_float))) if len(audio_float) else 0.0
            audio_peak = float(np.max(np.abs(audio_float))) if len(audio_float) else 0.0
            if not has_speech_energy(audio_rms, audio_peak, duration_secs):
                await self.stop_processing_metrics()
                return
            measuring = self._measure_task(audio_float)
            model_path = require_given(self._settings.model, "Whisper model")
            language = cast("Language | None", assert_given(self._settings.language))
            threshold = assert_given(self._settings.no_speech_prob)
            no_speech_threshold = threshold if threshold is not None else 0.75

            kwargs: dict[str, Any] = {
                "path_or_hf_repo": model_path,
                "temperature": 0.0,
                "language": language,
                "condition_on_previous_text": False,
                "no_speech_threshold": no_speech_threshold,
            }
            if self._initial_prompt:
                kwargs["initial_prompt"] = self._initial_prompt

            chunk = await asyncio.to_thread(mlx_whisper.transcribe, audio_float, **kwargs)
            parts: list[str] = []
            logprobs: list[float] = []
            for segment in cast("list[dict[str, Any]]", chunk.get("segments", [])):
                kept = accept_segment(
                    str(segment.get("text", "")),
                    no_speech_prob=float(segment.get("no_speech_prob", 0.0)),
                    avg_logprob=segment.get("avg_logprob"),
                    compression_ratio=segment.get("compression_ratio"),
                    no_speech_threshold=no_speech_threshold,
                    audio_rms=audio_rms,
                    duration_secs=duration_secs,
                )
                if kept:
                    parts.append(kept)
                    lp = _logprob(segment.get("avg_logprob"))
                    if lp is not None:
                        logprobs.append(lp)

            await self.stop_processing_metrics()

            text = " ".join(parts).strip()
            await self._report_measure(measuring, transcribed=bool(text), logprobs=logprobs)
            if text:
                await self._handle_transcription(text, True, language)
                logger.debug(f"Transcription: [{text}]")
                yield TranscriptionFrame(
                    text,
                    self._user_id,
                    time_now_iso8601(),
                    language,
                )
        except Exception as e:
            yield ErrorFrame(error=f"Unknown error occurred: {e}")


def stt_key(settings: Settings) -> ModelKey:
    name = resolve_whisper_model(settings.whisper_model, settings.whisper_device)
    return (name, settings.whisper_device, settings.whisper_compute_type)


def _check_device(settings: Settings) -> None:
    if settings.whisper_device == "mlx" and platform.system() != "Darwin":
        raise SttConfigError("WHISPER_DEVICE=mlx is only available on macOS")


def _warm_mlx(name: str) -> None:
    """mlx_whisper loads the model inside the first `transcribe` and keeps it per path: one second of silence,
    decoded at startup, moves that load (and kernel compilation) off the first answer of the session."""
    import mlx_whisper

    started = time.perf_counter()
    mlx_whisper.transcribe(
        np.zeros(16000, dtype=np.float32), path_or_hf_repo=name, language="es", temperature=0.0, verbose=None
    )
    logger.info("MLX Whisper warmed: model={} ms={}", name, int((time.perf_counter() - started) * 1000))


def warm_stt(settings: Settings) -> None:
    """Blocking: call from a thread. Loads (or downloads) the model so the first patient turn is not a cold start."""
    _check_device(settings)
    if settings.whisper_device == "mlx":
        _warm_mlx(resolve_whisper_model(settings.whisper_model, "mlx"))
        return
    key = stt_key(settings)
    SharedWhisperSTT.cache.get(key, SharedWhisperSTT.loader_factory(*key))


async def build_stt(settings: Settings) -> Any:
    """Fresh STT processor for one pipeline. Never loads a model on the event loop."""
    _check_device(settings)
    if settings.whisper_device == "mlx":
        name = resolve_whisper_model(settings.whisper_model, "mlx")
        return PromptedWhisperSTTMLX(
            initial_prompt=settings.whisper_initial_prompt,
            settings=PromptedWhisperSTTMLX.Settings(
                model=name,
                language=Language.ES,
                no_speech_prob=settings.whisper_no_speech_prob,
            ),
        )
    key = stt_key(settings)
    await SharedWhisperSTT.cache.aget(key, SharedWhisperSTT.loader_factory(*key))  # no-op when warm
    return SharedWhisperSTT(
        device=settings.whisper_device,
        compute_type=settings.whisper_compute_type,
        settings=SharedWhisperSTT.Settings(
            model=key[0],
            language=Language.ES,
            no_speech_prob=settings.whisper_no_speech_prob,
            initial_prompt=settings.whisper_initial_prompt,
        ),
    )
