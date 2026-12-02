import importlib.util
import sys
import types

# On Apple Silicon pipecat's whisper module imports mlx_whisper at import time even when only
# faster-whisper is used. Tests never run MLX: a stub keeps the module importable without it.
if importlib.util.find_spec("mlx_whisper") is None:
    sys.modules["mlx_whisper"] = types.ModuleType("mlx_whisper")
