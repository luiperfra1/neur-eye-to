"""How the person speaks: per-segment measures (numbers only) and their summary per logical turn."""

import math

import numpy as np
import pytest
from pipecat.frames.frames import InputAudioRawFrame, TranscriptionFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame
from starlette.testclient import TestClient

from app import create_app
from config import Settings, load_settings
from pipeline import PipecatEngine
from speech_features import SR, SegmentMeasure, SpeechMeter, analyze_segment
from tests.fakes import H, TOKEN, FakeProviders, FakeSTT, FakeTTSEngine
from tests.test_pipeline import is_msg, read_until, url
from tests.test_protocol_turns import protocol_session

pytestmark = pytest.mark.filterwarnings("ignore")
RNG = np.random.default_rng(7)


def voice(f0, seconds, amplitude=0.2):
    """A harmonic «vowel» whose F0 follows `f0(t)`."""
    t = np.arange(int(seconds * SR)) / SR
    phase = 2 * np.pi * np.cumsum(f0(t)) / SR
    return amplitude * sum(np.sin(k * phase) / k for k in range(1, 8))


def silence(seconds):
    return np.zeros(int(seconds * SR))


def noisy(x, level=0.002):
    return x + level * RNG.standard_normal(len(x))


def stats(m: SegmentMeasure):
    n = m.f0_frames
    mean = m.f0_sum / n
    sd = math.sqrt(max(0.0, (m.f0_sumsq - m.f0_sum**2 / n) / (n - 1)))
    return 100 * 2 ** (mean / 12), sd


def test_timing_pauses_and_the_synthetic_pad_are_measured_from_the_signal():
    audio = noisy(np.concatenate([silence(1.0), voice(lambda t: 150 + 0 * t, 1.2), silence(0.6), voice(lambda t: 150 + 0 * t, 1.0), silence(1.2)]))
    m = analyze_segment(np.concatenate([audio, np.zeros(SR // 2)]), pad_s=0.5)
    assert m is not None
    assert m.duration_s == pytest.approx(5.0, abs=0.01)  # the pad is not part of the person's audio
    assert m.lead_s == pytest.approx(1.0, abs=0.05)
    assert m.tail_s == pytest.approx(1.2, abs=0.05)
    assert m.span_s == pytest.approx(2.8, abs=0.06)
    assert (m.pause_count, m.long_pauses) == (1, 0)
    assert m.pause_total_s == pytest.approx(0.6, abs=0.05)
    assert m.articulation_s == pytest.approx(2.2, abs=0.08)
    assert m.snr_db > 30


def test_pitch_is_accurate_and_its_variability_is_in_semitones():
    flat = analyze_segment(noisy(np.concatenate([silence(0.8), voice(lambda t: 200 + 0 * t, 2.0), silence(0.8)])))
    hz, sd = stats(flat)
    assert hz == pytest.approx(200, abs=1.5)
    assert sd < 0.1  # a monotone voice
    glide = analyze_segment(noisy(np.concatenate([silence(0.8), voice(lambda t: 120 + 60 * t / 2.0, 2.0), silence(0.8)])))
    _, sd = stats(glide)
    # 120→180 Hz is 7.02 semitones; a uniform glide has SD = range / √12 ≈ 2.03.
    assert sd == pytest.approx(7.02 / math.sqrt(12), abs=0.25)
    assert glide.hnr_sum / glide.f0_frames > 15  # a clean harmonic voice


def test_a_pause_of_two_seconds_or_more_is_a_long_pause():
    m = analyze_segment(noisy(np.concatenate([silence(0.8), voice(lambda t: 140 + 0 * t, 0.8), silence(2.3), voice(lambda t: 140 + 0 * t, 0.8), silence(0.8)])))
    assert (m.pause_count, m.long_pauses) == (1, 1)
    assert m.pause_max_s == pytest.approx(2.3, abs=0.05)


def test_noise_or_silence_is_not_speech():
    assert analyze_segment(0.01 * RNG.standard_normal(3 * SR)) is None
    assert analyze_segment(np.zeros(3 * SR)) is None
    assert analyze_segment(np.zeros(100)) is None


def test_a_noisy_room_lowers_the_signal_to_noise_estimate():
    clean = analyze_segment(noisy(np.concatenate([silence(1.0), voice(lambda t: 150 + 0 * t, 1.5), silence(1.0)]), 0.001))
    loud = analyze_segment(noisy(np.concatenate([silence(1.0), voice(lambda t: 150 + 0 * t, 1.5), silence(1.0)]), 0.05))
    assert loud is not None and clean is not None
    assert loud.snr_db < clean.snr_db - 15


def measure(**over):
    base = dict(
        duration_s=3.0, lead_s=1.0, tail_s=1.0, span_s=1.0, articulation_s=0.8, pause_count=1, pause_total_s=0.2,
        pause_max_s=0.2, long_pauses=0, snr_db=30.0, f0_frames=80, f0_sum=80 * 7.0, f0_sumsq=80 * 49.0 + 79 * 4.0,
        hnr_sum=80 * 15.0, level_frames=90, level_sum=90 * -30.0, level_sumsq=90 * 900.0 + 89 * 9.0,
    )
    return SegmentMeasure(**{**base, **over})


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


def test_the_turn_summary_joins_its_segments_and_measures_the_gap_between_them():
    clock = Clock()
    meter = SpeechMeter(clock)
    clock.now = 100.0
    meter.heard()  # the question ended here
    # Segment 1: audio 98.5–101.5 s on the meter's clock (VAD stop at 101.5, 3 s long): speech 99.5–100.5.
    meter.add(measure(), stop_at=101.5, transcribed=True, logprobs=[-0.2])
    # Segment 2: stop 105.0, 3 s long → audio starts 102.0, speech at 103.0; segment 1 speech ended at 100.5.
    meter.add(measure(), stop_at=105.0, transcribed=False)
    s = meter.take()
    assert s is not None
    assert (s["segments"], s["voicedSegments"], s["transcribedSegments"]) == (2, 2, 1)
    # Each segment: 1 pause of 0.2 s; the gap between them (103.0 − 100.5 = 2.5 s) is one more, and long.
    assert (s["pauses"], s["longPauses"]) == (3, 1)
    assert s["pauseMs"] == 2900 and s["pauseMaxMs"] == 2500
    assert s["speechMs"] == 4500 and s["articulationMs"] == 1600
    # Onset of the first speech: 101.5 − 3.0 + 1.0 = 99.5, before the end of the question at 100: no latency.
    assert s["latencyMs"] is None and s["overlap"] is False
    assert s["f0Frames"] == 160 and s["f0SdSt"] == pytest.approx(2.0, abs=0.02)
    assert s["levelSdDb"] == pytest.approx(3.0, abs=0.02)
    assert s["asrLogprob"] == -0.2 and s["snrDb"] == 30.0
    assert meter.take() is None  # taken once


def test_time_to_answer_starts_when_the_question_was_heard_and_overlap_is_not_a_latency():
    clock = Clock()
    meter = SpeechMeter(clock)
    clock.now = 50.0
    meter.heard()
    meter.add(measure(), stop_at=54.0, transcribed=True)  # onset 54 − 3 + 1 = 52.0 → 2.0 s after the question
    assert meter.take()["latencyMs"] == 2000
    clock.now = 60.0
    meter.began()  # the assistant is speaking again…
    meter.add(measure(), stop_at=63.0, transcribed=True)  # …and the person starts at 61.0, over it
    s = meter.take()
    assert s["latencyMs"] is None and s["overlap"] is True


def test_voice_without_a_measure_still_counts_as_a_segment():
    meter = SpeechMeter(Clock())
    meter.add(None, stop_at=None, transcribed=False)
    s = meter.take()
    assert (s["segments"], s["voicedSegments"], s["speechMs"], s["f0SdSt"], s["latencyMs"]) == (1, 0, 0, None, None)


class MeasuringSTT(FakeSTT):
    """The fake STT with the measuring hook the real Whisper services have."""

    meter = None

    async def process_frame(self, frame, direction):
        if isinstance(frame, InputAudioRawFrame) and not self.sent and self.meter is not None:
            self.sent = True
            await self.push_frame(VADUserStartedSpeakingFrame(start_secs=0.0, timestamp=0.0))
            self.meter.add(measure(), stop_at=None, transcribed=True, logprobs=[-0.3])
            await self.push_frame(TranscriptionFrame(text=self.text, user_id="u", timestamp="t", finalized=True))
            await self.push_frame(VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=0.0))
            return
        await super().process_frame(frame, direction)


class MeasuringProviders(FakeProviders):
    async def stt(self):
        return MeasuringSTT(self.stt_text)


@pytest.mark.parametrize("enabled", [True, False])
def test_the_transcript_of_a_protocol_turn_carries_its_numeric_summary_only_when_enabled(enabled):
    providers = MeasuringProviders(FakeTTSEngine(), [["no"]], stt_text="Pues estoy bien")
    settings = Settings(token=TOKEN, user_turn_grace_secs=0.05, speech_features=enabled)
    app = create_app(settings, PipecatEngine(settings, providers))
    with TestClient(app) as c:
        protocol_session(c)
        frames: list = []
        with c.websocket_connect(url(), headers=H) as ws:
            read_until(ws, is_msg("media.ready", connectionId="c1"), frames)
            ws.send_bytes(b"\x01\x00" * 320)
            assert read_until(ws, is_msg("patient.transcript"), frames)
    event = next(f[1] for f in frames if f[0] == "msg" and f[1]["type"] == "patient.transcript")
    if enabled:
        assert event["speech"]["v"] == 1 and event["speech"]["asrLogprob"] == -0.3
        assert all(isinstance(v, (int, float, bool)) or v is None for v in event["speech"].values())
    else:
        assert "speech" not in event


def test_speech_features_can_be_turned_off():
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN}).speech_features is True
    assert load_settings({"CONVERSATION_INTERNAL_TOKEN": TOKEN, "SPEECH_FEATURES": "false"}).speech_features is False


def syllables(rate, seconds, f0=140.0):
    """Voice cut into syllables: `rate` loudness peaks per second with deep dips between them."""
    t = np.arange(int(seconds * SR)) / SR
    return voice(lambda u: f0 + 0 * u, seconds) * np.abs(np.sin(np.pi * rate * t)) ** 1.5


def test_syllable_nuclei_follow_the_rhythm_without_any_transcript():
    fast = analyze_segment(noisy(np.concatenate([silence(0.5), syllables(5, 2.0), silence(0.5)])))
    slow = analyze_segment(noisy(np.concatenate([silence(0.5), syllables(2, 3.0), silence(0.5)])))
    assert fast and slow
    assert abs(fast.nuclei - 10) <= 1
    assert abs(slow.nuclei - 6) <= 1
    # Without voice there is no nucleus, however loud the noise.
    noise = analyze_segment(np.concatenate([silence(0.3), 0.2 * RNG.standard_normal(SR), silence(0.3)]))
    assert noise is None or noise.nuclei <= 1


def test_the_modulation_spectrum_moves_to_the_slow_band_when_syllables_slow_down():
    """Liss et al. 2010: dysarthric speech loses energy around the syllabic rate (≈ 4 Hz)."""
    fluent = analyze_segment(noisy(np.concatenate([silence(0.3), syllables(4.5, 2.5), silence(0.3)])))
    dragged = analyze_segment(noisy(np.concatenate([silence(0.3), syllables(1.5, 3.0), silence(0.3)])))
    assert fluent and dragged and fluent.ems_s > 2 and dragged.ems_s > 2
    f_slow, f_syll, _ = (v / fluent.ems_s for v in fluent.ems)
    d_slow, d_syll, _ = (v / dragged.ems_s for v in dragged.ems)
    assert f_syll > f_slow and f_syll > 0.5
    assert d_slow > 0.82 > f_slow
    # A span too short to resolve the slow band is left out rather than guessed.
    short = analyze_segment(noisy(np.concatenate([silence(0.3), syllables(4, 0.6), silence(0.3)])))
    assert short and short.ems_s == 0


def test_the_turn_summary_adds_nuclei_and_weighs_the_modulation_shares_by_duration():
    meter = SpeechMeter(clock=Clock())
    meter.add(measure(nuclei=4, ems_s=1.0, ems=(0.9, 0.08, 0.02)), stop_at=101.0, transcribed=True)
    meter.add(measure(nuclei=6, ems_s=3.0, ems=(3 * 0.5, 3 * 0.4, 3 * 0.1)), stop_at=104.0, transcribed=True)
    meter.add(measure(nuclei=1), stop_at=105.0, transcribed=False)
    s = meter.take()
    assert s and s["nuclei"] == 11 and s["emsMs"] == 4000
    assert s["emsSlow"] == round((0.9 + 1.5) / 4, 3) and s["emsSyllabic"] == round((0.08 + 1.2) / 4, 3)
    empty = SpeechMeter(clock=Clock())
    empty.add(measure(), stop_at=101.0, transcribed=True)
    e = empty.take()
    assert e and e["emsMs"] == 0 and e["emsSlow"] is None and e["nuclei"] == 0


# Formants (Hz) of Spanish vowels and the band (Hz) of a few consonant noises, to build distinct syllables.
VOWELS = {"a": (750, 1250, 2600), "e": (480, 1900, 2600), "i": (300, 2300, 3000), "o": (500, 900, 2500), "u": (330, 750, 2400)}
CONSONANTS = {"t": (3000, 6000), "k": (1500, 2500), "s": (4500, 7500), "p": (400, 1200), "f": (6000, 7800), "x": (1000, 3500)}


def syllable(c, v, f0=130.0, seconds=0.2):
    """A consonant noise burst followed by a vowel shaped by its formants, then a short gap."""
    lo, hi = CONSONANTS[c]
    spectrum = np.fft.rfft(RNG.standard_normal(int(0.05 * SR)))
    freq = np.fft.rfftfreq(int(0.05 * SR), 1 / SR)
    burst = 0.08 * np.fft.irfft(spectrum * ((freq >= lo) & (freq <= hi)), int(0.05 * SR))
    t = np.arange(int(seconds * SR)) / SR
    harmonics = [k for k in range(1, int(4000 / f0))]
    gain = [sum(math.exp(-(((k * f0) - f) / 90) ** 2) for f in VOWELS[v]) + 0.02 for k in harmonics]
    vowel = sum(g * np.sin(2 * np.pi * k * f0 * t) for k, g in zip(harmonics, gain, strict=True))
    vowel = 0.2 * vowel / np.abs(vowel).max() * np.hanning(len(t)) ** 0.3
    return np.concatenate([burst, vowel, silence(0.04)])


def test_a_syllable_said_three_times_in_a_row_is_a_repetition_and_different_syllables_are_not():
    """Stuttering-like iterations and palilalia (Benke et al. 2000), which the recognizer tends to leave out."""
    said = [syllable("t", "a")] * 3 + [syllable("k", "e"), syllable("s", "i"), syllable("p", "o")]
    repeated = analyze_segment(noisy(np.concatenate([silence(0.5), *said, silence(0.6)])))
    assert repeated and repeated.repeats == 1
    assert 0.4 < repeated.repeat_s < 1.6
    varied = [syllable(c, v) for c, v in (("t", "a"), ("k", "e"), ("s", "i"), ("p", "o"), ("f", "u"), ("x", "e"))]
    fluent = analyze_segment(noisy(np.concatenate([silence(0.5), *varied, silence(0.6)])))
    assert fluent and fluent.repeats == 0 and fluent.repeat_s == 0
    # Two times is not an iteration («sí, sí»): it takes three.
    twice = [syllable("t", "a")] * 2 + varied[1:]
    once_more = analyze_segment(noisy(np.concatenate([silence(0.5), *twice, silence(0.6)])))
    assert once_more and once_more.repeats == 0


def test_a_long_held_vowel_is_not_a_repetition():
    """Slow, stretched speech (dysarthria) looks like itself at any period: inside a repeated unit the sound changes."""
    held = analyze_segment(noisy(np.concatenate([silence(0.5), voice(lambda u: 120 + 0 * u, 2.0), silence(0.6)])))
    assert held and held.repeats == 0


def test_the_turn_summary_adds_up_the_repetitions():
    meter = SpeechMeter(clock=Clock())
    meter.add(measure(repeats=1, repeat_s=0.75), stop_at=101.0, transcribed=True)
    meter.add(measure(repeats=2, repeat_s=1.5), stop_at=104.0, transcribed=True)
    s = meter.take()
    assert s and s["repeats"] == 3 and s["repeatMs"] == 2250
