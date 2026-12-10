"""Natural replies: cleaned rather than discarded, trimmed to whole sentences, never a repetition of the last turns."""

import json

import pytest

from protocol_assist import parse_reply, polish, repeats_history, reply
from protocol_classifier import classify

pytestmark = pytest.mark.filterwarnings("ignore")
ALLOWED = {"F0.1.saludo.b01": "Responde cualquier cosa"}


def test_markdown_emphasis_is_cleaned_not_a_reason_to_drop_the_reply():
    assert parse_reply("Me alegra que esté *muy* bien hoy.") == "Me alegra que esté muy bien hoy."
    assert parse_reply("**Claro**, vamos con calma.") == "Claro, vamos con calma."
    assert parse_reply("## Vamos con calma.") == "Vamos con calma."


def test_real_leaks_still_drop_the_reply():
    assert parse_reply('{"reply": "hola"}') is None
    assert parse_reply("<think>x</think>Hola.") is None
    assert parse_reply("Mire https://x.com") is None
    assert parse_reply("Use `codigo`.") is None


def test_stock_openers_and_empty_courtesy_sentences_go_away():
    assert polish("Entiendo. Una mala noche se nota al día siguiente.") == "Una mala noche se nota al día siguiente."
    assert polish("Vale, entendido. Vamos con calma, entonces.") == "Vamos con calma, entonces."
    assert polish("Gracias por compartirlo. Qué bien empezar el día en compañía.") == "Qué bien empezar el día en compañía."
    # «Entiendo que…» is content, not a stock opener; a lone opener is kept rather than leaving nothing.
    assert polish("Entiendo que le moleste la espalda.") == "Entiendo que le moleste la espalda."
    assert polish("Entendido.") == "Entendido."


def test_natural_mode_trims_to_whole_sentences_and_strict_mode_still_drops():
    long = "Es para saber cómo está antes de empezar. " + "Y así adaptar la actividad a usted con calma y sin prisa. " * 5
    assert parse_reply(long, max_words=20) is None
    assert parse_reply(long, max_words=20, trim=True) == (
        "Es para saber cómo está antes de empezar. Y así adaptar la actividad a usted con calma y sin prisa."
    )
    # A single sentence already over the limit cannot be cut safely.
    assert parse_reply("palabra " * 30 + ".", max_words=20, trim=True) is None


HISTORY = [
    {"role": "assistant", "text": "Vaya, una mala noche se nota al día siguiente. Del 0 al 5, ¿cuánto dolor tiene ahora?"},
    {"role": "patient", "text": "Un tres."},
]


def test_repetition_is_detected_by_sentence_and_wording_variants():
    assert repeats_history("Vaya, una mala noche se nota al día siguiente.", HISTORY)
    assert repeats_history("Vaya, una mala noche se nota mucho al día siguiente.", HISTORY)
    assert not repeats_history("Qué bien empezar el día en compañía.", HISTORY)
    assert not repeats_history("Muy bien.", [{"role": "assistant", "text": "Muy bien."}])  # too short to count
    assert not repeats_history("Un tres.", HISTORY)  # only the assistant's own lines count
    assert not repeats_history("Vaya, una mala noche se nota al día siguiente.", None)


async def test_assist_drops_a_reply_that_repeats_the_last_turn():
    async def fake(_messages):
        return "Vaya, una mala noche se nota al día siguiente. Del 0 al 5, ¿cuánto dolor tiene?"

    assert await reply(fake, "Del 0 al 5, ¿cuánto dolor tiene?", "¿qué?", natural=True, history=HISTORY) is None
    assert await reply(fake, "Del 0 al 5, ¿cuánto dolor tiene?", "¿qué?", natural=True, history=[]) is not None


async def test_classifier_keeps_the_answer_but_drops_a_repeated_reply():
    async def fake(_messages):
        return json.dumps(
            {"intent": "answer", "answerCode": "F0.1.saludo.b01", "numericValue": None, "needsReview": False,
             "act": "none", "candidate": "valid", "reply": "*Vaya*, una mala noche se nota al día siguiente."}
        )

    out = await classify(fake, "¿Cómo se encuentra hoy?", ALLOWED, "Regular", {}, natural=True, history=HISTORY)
    assert out["answerCode"] == "F0.1.saludo.b01" and out["reply"] is None
    fresh = await classify(fake, "¿Cómo se encuentra hoy?", ALLOWED, "Regular", {}, natural=True, history=[])
    assert fresh["reply"] == "Vaya, una mala noche se nota al día siguiente."
