"""Narrator for the guided protocol: one short link sentence between two Word questions.

It receives only the next question's literal text (no patient content). Anything that is not exactly a
brief, question-free, plain sentence is discarded, and Node falls back to a catalog link or none."""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable

MAX_WORDS = 18
BRIDGE_SYSTEM = (
    "Eres la voz de una guía de evaluación. Escribe UNA sola frase breve en español (máximo 18 palabras) "
    "que sirva de transición amable antes de la siguiente pregunta. No hagas preguntas, no valores ni "
    "interpretes nada de la persona, no des consejos ni datos clínicos, no repitas la pregunta. "
    'Responde solo con la frase, sin comillas.'
)
_FORBIDDEN = re.compile(r"<\s*/?\s*think|[?¿{}\[\]<>`]|https?://|www\.|\n", re.IGNORECASE)


def build_messages(next_question: str) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": BRIDGE_SYSTEM},
        {"role": "user", "content": f"Siguiente pregunta (no la repitas):\n<pregunta>\n{next_question}\n</pregunta>"},
    ]


def parse_transition(raw: str) -> str | None:
    text = (raw or "").strip().strip('"«»').strip()
    if not text or _FORBIDDEN.search(text):
        return None
    if len(text.split()) > MAX_WORDS or len(re.findall(r"[.!]", text.rstrip(".!"))) > 0:
        return None  # more than one sentence
    return text if text.endswith((".", "!")) else text + "."


async def transition(complete: Callable[[list[dict[str, str]]], Awaitable[str]], next_question: str) -> str | None:
    return parse_transition(await complete(build_messages(next_question)))
