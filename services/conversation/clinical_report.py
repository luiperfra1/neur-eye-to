"""Narrative of the clinical report draft, written from structured findings computed by Node.

The model only words what the rules already found: Node sends de-identified facts (no names, codes or
dates of birth), checks every figure of the answer against them and falls back to its own template
when a section does not pass. Nothing here decides a finding, a cut-off or a recommendation.
"""

from __future__ import annotations

import json
import re
from typing import Any, Awaitable, Callable

SECTIONS = ("sintesis", "dominios", "interaccion", "evolucion")
MAX_SECTION_CHARS = 4000

SYSTEM = """Redactas el borrador de un informe clínico de terapia ocupacional. La valoración es una actividad de
la vida diaria («Poner la mesa») guiada por un asistente de voz y observada por un sistema de visión. Recibes
HECHOS en JSON ya calculados por reglas; tu tarea es solo redactarlos.

Reglas:
1. Usa únicamente los hechos dados. No añadas datos, cifras, causas, diagnósticos ni pronósticos.
2. Las marcas de cada variable son orientativas: nunca las presentes como la puntuación del instrumento de
   referencia ni como un diagnóstico. Di que «se observaron» y, cuando proceda, que conviene confirmarlo con
   el instrumento de referencia que figura en los hechos.
3. Copia cada cifra exactamente como aparece en los hechos, con la coma decimal. No calcules cifras nuevas.
4. Una variable sin marcas en tareas no evaluadas no es un resultado normal: dilo si la cobertura es incompleta.
5. Si la valoración fue parcial, interrumpida o cancelada, indícalo. Si alguna observación procede de
   simulación manual o solo de lo que declaró la persona, indícalo.
6. Al comparar con valoraciones anteriores, nombra la versión del protocolo cuando cambie entre ellas y señala
   las valoraciones parciales. Expresa los cambios con las cifras dadas, aunque sean pequeños.
7. Escribe en tercera persona («la persona evaluada»), sin nombres, en español de España, con registro clínico
   y frases claras. No incluyas recomendaciones: el sistema las añade aparte.
8. Los hechos de «habla» describen cómo habló la persona, no lo que dijo, y el sistema los redacta en su propio
   apartado. En la síntesis puedes mencionarlos en una sola frase, con sus cifras y diciendo hacia dónde
   cambiaron, pero nunca digas que indican, sugieren o son compatibles con una depresión, una disartria o una
   afasia: solo que van en la dirección que la literatura asocia a ellas, si así figura en los hechos.

Devuelve solo un objeto JSON con estas claves de texto:
- "sintesis": 3 a 5 frases con lo más relevante de esta valoración.
- "dominios": un párrafo por cada dominio con marcas o con observaciones sin determinar, en el orden dado,
  separados por una línea en blanco. Si no hay ninguno, una frase que lo diga.
- "interaccion": un párrafo sobre cómo transcurrió la interacción con el asistente y la visión.
- "evolucion": un párrafo sobre los cambios respecto a valoraciones anteriores; si no hay, una frase que lo diga.
"""

JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {name: {"type": "string"} for name in SECTIONS},
    "required": list(SECTIONS),
    "additionalProperties": False,
}

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def build_messages(facts: dict[str, Any]) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": SYSTEM},
        {"role": "user", "content": "HECHOS:\n" + json.dumps(facts, ensure_ascii=False, indent=1)},
    ]


def parse_sections(raw: str) -> dict[str, str] | None:
    """The four sections as plain text, or None when the answer is not the object asked for."""
    text = _FENCE.sub("", raw.strip())
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    sections: dict[str, str] = {}
    for name in SECTIONS:
        value = data.get(name)
        if isinstance(value, str) and value.strip():
            sections[name] = value.strip()[:MAX_SECTION_CHARS]
    return sections or None


async def write_sections(
    complete: Callable[[list[dict[str, str]]], Awaitable[str]],
    facts: dict[str, Any],
) -> dict[str, str] | None:
    return parse_sections(await complete(build_messages(facts)))
