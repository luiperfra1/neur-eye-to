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


# A link must be a neutral courtesy: no identity, no hints, no requests, no clinical or memory topics, no numbers.
_CONTENT = re.compile(
    r"\d|\b(cero|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b|"
    r"\b(mi nombre|me llamo|soy|nombre|llam\w*|dolor|duele\w*|memori\w*|recuerd\w*|record\w*|palabras?|personas?|"
    r"responda\w*|respond\w*|dig[ao]\w*|diga\w*|cuent\w*|piens\w*|pien\w*|intent\w*|repit\w*|"
    r"debe\w*|tiene que|tiene\s+\w+|puede\w*|podr\w*|quiere\w*|necesit\w*|mueva\w*|levant\w*|"
    r"bien|mal|correct\w*|incorrect\w*|perfect\w*|excelent\w*|enhorabuena|felicit\w*|diagn\w*|"
    r"sínto\w*|sinto\w*|ansied\w*|triste\w*|ánimo|animo|hoy|ayer|mañana|día|dia|lunes|martes)\b",
    re.IGNORECASE,
)


def parse_transition(raw: str, next_question: str | None = None) -> str | None:
    text = (raw or "").strip().strip('"«»').strip()
    if not text or _FORBIDDEN.search(text) or _CONTENT.search(text):
        return None
    # Capitalised words after the first one are names or titles, never a neutral courtesy.
    if re.search(r"(?<=\s)[A-ZÁÉÍÓÚÑ]\w+", text):
        return None
    if next_question:
        words = {w for w in re.findall(r"\w{5,}", next_question.lower())}
        if words & set(re.findall(r"\w{5,}", text.lower())):
            return None  # would echo or hint at the next question
    if len(text.split()) > MAX_WORDS or len(re.findall(r"[.!]", text.rstrip(".!"))) > 0:
        return None  # more than one sentence
    return text if text.endswith((".", "!")) else text + "."


async def transition(complete: Callable[[list[dict[str, str]]], Awaitable[str]], next_question: str) -> str | None:
    return parse_transition(await complete(build_messages(next_question)), next_question)
