"""Logging that cannot carry conversation content. Called before any provider is built."""

from __future__ import annotations

import logging
import sys
from typing import Any

from loguru import logger

THIRD_PARTY = ("pipecat", "ptts", "faster_whisper", "openai", "httpx", "httpcore", "huggingface", "mlx", "numba")


def _filter(record: Any) -> bool:
    name = record["name"] or ""
    if not name.startswith(THIRD_PARTY):
        return True  # application records carry only codes, opaque ids and states
    # Libraries log transcripts, TTS text and remote error bodies: keep only that something failed.
    if record["level"].no < logger.level("WARNING").no:
        return False
    record["message"] = "third-party {} (details withheld)".format(record["level"].name.lower())
    record["extra"].clear()
    record["exception"] = None
    return True


def configure_logging() -> None:
    logger.remove()  # drops Loguru's default DEBUG sink
    logger.add(sys.stderr, level="INFO", filter=_filter, backtrace=False, diagnose=False, enqueue=False)
    logging.basicConfig(level=logging.WARNING, force=True)
    for noisy in ("uvicorn.access", "httpx", "httpcore", "openai"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
