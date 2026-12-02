"""STT per platform. The model is shared; every pipeline gets its own processor.

faster-whisper (CPU/CUDA) is cached by model+device+compute_type. MLX is only reachable through the
explicit `mlx` device on macOS. There is no silent CUDA→CPU fallback: a failed load is an error.
"""

from __future__ import annotations

import asyncio
import platform
import threading
from collections.abc import Callable
from typing import Any

from pipecat.services.whisper.stt import MLXModel, Model, WhisperSTTService, WhisperSTTServiceMLX
from pipecat.transcriptions.language import Language

from config import Settings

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


_MODELS = {"large-v3-turbo": Model.LARGE_V3_TURBO.value}


def _faster_whisper_loader(name: str, device: str, compute_type: str) -> Callable[[], Any]:
    def load() -> Any:
        from faster_whisper import WhisperModel

        return WhisperModel(name, device=device, compute_type=compute_type)

    return load


class SharedWhisperSTT(WhisperSTTService):
    """pipecat 1.17 calls `_load()` from `WhisperSTTService.__init__` (verified in the installed
    version); here it takes the model from the cache instead of building a new one. Audio buffers
    live in each processor instance, never in the shared model."""

    cache: ModelCache = ModelCache()
    loader_factory: Callable[[str, str, str], Callable[[], Any]] = staticmethod(_faster_whisper_loader)

    def _load(self) -> None:
        key = (str(self._settings.model), self._device, self._compute_type)
        self._model = self.cache.get(key, self.loader_factory(*key))
        unsupported = self._unsupported_language()
        if unsupported:
            raise ValueError(unsupported)


def stt_key(settings: Settings) -> ModelKey:
    name = _MODELS.get(settings.whisper_model, settings.whisper_model)
    return (name, settings.whisper_device, settings.whisper_compute_type)


def _check_device(settings: Settings) -> None:
    if settings.whisper_device == "mlx" and platform.system() != "Darwin":
        raise SttConfigError("WHISPER_DEVICE=mlx is only available on macOS")


def warm_stt(settings: Settings) -> None:
    """Blocking: call from a thread. MLX loads on demand, so there is nothing to warm."""
    _check_device(settings)
    if settings.whisper_device == "mlx":
        return
    key = stt_key(settings)
    SharedWhisperSTT.cache.get(key, SharedWhisperSTT.loader_factory(*key))


async def build_stt(settings: Settings) -> Any:
    """Fresh STT processor for one pipeline. Never loads a model on the event loop."""
    _check_device(settings)
    if settings.whisper_device == "mlx":
        name = {"large-v3-turbo": MLXModel.LARGE_V3_TURBO.value}.get(settings.whisper_model, settings.whisper_model)
        return WhisperSTTServiceMLX(
            settings=WhisperSTTServiceMLX.Settings(model=name, language=Language.ES)
        )
    key = stt_key(settings)
    await SharedWhisperSTT.cache.aget(key, SharedWhisperSTT.loader_factory(*key))  # no-op when warm
    return SharedWhisperSTT(
        device=settings.whisper_device,
        compute_type=settings.whisper_compute_type,
        settings=SharedWhisperSTT.Settings(model=key[0], language=Language.ES),
    )
