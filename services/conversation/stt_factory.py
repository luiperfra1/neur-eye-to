"""STT per platform. MLX is imported only on macOS; CUDA→CPU is never a silent fallback."""

from __future__ import annotations

from typing import Any

from pipecat.transcriptions.language import Language

from config import Settings

import platform

_shared_model: Any = None


def build_stt(settings: Settings) -> Any:
    if settings.whisper_device == "mlx":
        from pipecat.services.whisper.stt import MLXModel, WhisperSTTServiceMLX

        return WhisperSTTServiceMLX(
            settings=WhisperSTTServiceMLX.Settings(model=MLXModel.LARGE_V3_TURBO, language=Language.ES)
        )
    from pipecat.services.whisper.stt import Model, WhisperSTTService

    models = {"large-v3-turbo": Model.LARGE_V3_TURBO}
    model = models.get(settings.whisper_model, settings.whisper_model)

    class CachedWhisperSTT(WhisperSTTService):
        """Pipecat loads the model in __init__; share it so reconnections do not reload it."""

        def _load(self) -> None:
            global _shared_model
            if _shared_model is None:
                super()._load()
                _shared_model = self._model
            else:
                self._model = _shared_model

    if platform.system() == "Darwin":
        from pipecat.services.whisper.stt import MLXModel, WhisperSTTServiceMLX

        stt = WhisperSTTServiceMLX(
            settings=WhisperSTTService.Settings(model=model, language=Language.ES)
        )
    else:
        from pipecat.services.whisper.stt import Model, WhisperSTTService

        stt = WhisperSTTService(
            device=settings.whisper_device,
                    compute_type=settings.whisper_compute_type,
                    settings=WhisperSTTService.Settings(model=model, language=Language.ES),
        )   

    return stt
