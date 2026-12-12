"""Whose voice each segment is: enrollment, labels, the events Node receives, and the recording's tracks.

Synthetic data only: embeddings drawn around made-up "voices", tones for the recording, and (when the macOS
`say` command and the cached model are both present) two synthetic voices. No recording of a person is used.
"""

from __future__ import annotations

import asyncio
import io
import json
import shutil
import struct
import subprocess
import wave

import numpy as np
import pytest
from pipecat.frames.frames import InputAudioRawFrame, TranscriptionFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame
from starlette.testclient import TestClient

import speaker_voice as sv
from app import create_app
from config import ConfigError, Settings, load_settings
from pipeline import PipecatEngine
from recording_tracks import TrackError, merge_spans, parse_request, render_track
from speech_features import SpeechMeter
from stt_factory import SpeechMeasuring
from tests.fakes import EID, H, TOKEN, FakeProviders, FakeSTT, FakeTTSEngine, create_body
from tests.test_pipeline import is_msg, read_until, url
from tests.test_protocol_turns import protocol_session
from tests.test_speech_features import Clock, measure

pytestmark = pytest.mark.filterwarnings("ignore")
DIM = 512


def unit(v):
    return (v / np.linalg.norm(v)).astype(np.float32)


class Voices:
    """Made-up speakers: each a direction in the embedding space; a segment is that direction plus noise."""

    def __init__(self, seed=1):
        self.rng = np.random.default_rng(seed)
        self.centers: dict[str, np.ndarray] = {}

    def sample(self, who: str, speech_s: float = 2.0, spread: float = 0.9) -> sv.VoiceSample:
        if who not in self.centers:
            self.centers[who] = unit(self.rng.standard_normal(DIM))
        noise = self.rng.standard_normal(DIM) / np.sqrt(DIM)
        return sv.VoiceSample(unit(self.centers[who] + spread * noise), speech_s, speech_s + 0.6)


def ref(n: int) -> sv.SegmentRef:
    return sv.SegmentRef("c1", n, n * 1000, n * 1000 + 900)


def profile(**over) -> sv.VoiceProfile:
    return sv.VoiceProfile(sv.VoiceConfig(**over), object())  # any embedder: these tests never call it


# --- features -------------------------------------------------------------------------------------


def test_the_filterbank_has_80_bands_every_10_ms_and_is_mean_normalised():
    t = np.arange(16000) / 16000
    feats = sv.fbank(0.1 * np.sin(2 * np.pi * 220 * t))
    assert feats.shape == (98, 80)  # (16000 − 400) // 160 + 1
    assert np.allclose(feats.mean(axis=0), 0, atol=1e-4)
    assert sv.fbank(np.zeros(100)).shape == (0, 80)


def test_only_the_speech_of_a_segment_is_kept_for_the_embedding():
    rng = np.random.default_rng(3)
    t = np.arange(16000) / 16000
    tone = 0.2 * np.sin(2 * np.pi * 180 * t)
    audio = np.concatenate([0.001 * rng.standard_normal(8000), tone, 0.001 * rng.standard_normal(8000)])
    speech = sv.speech_only(audio)
    assert 15000 <= len(speech) <= 17500  # the tone and a few frames of margin, not the silences


class FixedEmbedder:
    def __init__(self):
        self.calls = 0

    def embed(self, speech):
        self.calls += 1
        return unit(np.ones(DIM)) if len(speech) >= 8000 else None


def test_a_segment_is_measured_without_its_pad_and_long_ones_are_split_into_windows():
    rng = np.random.default_rng(4)
    t = np.arange(int(4.0 * 16000)) / 16000
    voice = 0.2 * np.sin(2 * np.pi * 150 * t) * (1 + 0.3 * np.sin(2 * np.pi * 3 * t))
    audio = np.concatenate([0.001 * rng.standard_normal(8000), voice, np.zeros(8000)])
    sample = sv.measure_voice(FixedEmbedder(), audio, pad_s=0.5)
    assert sample.duration_s == pytest.approx(4.5, abs=0.01)
    assert sample.lead_s == pytest.approx(0.5, abs=0.06)
    assert sample.speech_s == pytest.approx(4.0, abs=0.1)
    assert sample.embedding is not None and len(sample.windows) >= 3
    assert all(0 <= a < b <= sample.duration_s and speech > 0 for a, b, speech, _ in sample.windows)
    silent = sv.measure_voice(FixedEmbedder(), np.zeros(16000))
    assert silent.embedding is None and silent.speech_s == 0


# --- enrollment and labels ------------------------------------------------------------------------


def test_the_voice_is_learned_from_the_first_answers_and_then_tells_the_patient_from_others():
    v, p = Voices(), profile()
    assert p.state == "learning"
    for n in range(4):
        verdict, relabels = p.observe(v.sample("patient", 3.0), ref(n), eligible=True)
        if n < 3:
            assert verdict.label == "unknown" and not relabels
    assert p.state == "learned"
    assert {r.segment for r, _ in relabels} == {0, 1, 2}  # the answers it was learned from get their label now
    assert all(label.label == "patient" for _, label in relabels)
    assert p.observe(v.sample("patient"), ref(5), eligible=True)[0].label == "patient"
    other = p.observe(v.sample("clinician"), ref(6), eligible=False)[0]
    assert other.label == "other" and other.score is not None and other.score < 0.25
    # Too little speech to judge a voice: never called someone else's.
    assert p.observe(v.sample("clinician", 0.6), ref(7), eligible=False)[0].label == "uncertain"


def test_answers_that_overlap_the_assistant_or_are_too_short_do_not_teach_the_voice():
    v, p = Voices(), profile()
    for n in range(6):
        p.observe(v.sample("patient", 3.0), ref(n), eligible=False)  # spoken while the assistant played
    for n in range(6, 20):
        p.observe(v.sample("patient", 0.5), ref(n), eligible=True)
    assert p.state == "learning" and p.snapshot()["speechMs"] == 0


def test_a_clinician_who_speaks_during_enrollment_is_left_out_of_the_voiceprint():
    v, p = Voices(seed=2), profile()
    order = ["patient", "patient", "clinician", "patient", "patient", "patient"]
    for n, who in enumerate(order):
        p.observe(v.sample(who, 2.5), ref(n), eligible=True)
        if p.state == "learned":
            break
    assert p.state == "learned"
    assert p.label(v.sample("patient").embedding, 2.0).label == "patient"
    assert p.label(v.sample("clinician").embedding, 2.0).label == "other"


def test_when_no_voice_dominates_learning_waits_and_says_several_voices_were_heard():
    v, p = Voices(seed=5), profile()
    for n, who in enumerate(["a", "b", "a", "b", "a", "b"]):
        p.observe(v.sample(who, 2.0), ref(n), eligible=True)
    assert p.state == "learning" and p.snapshot()["mixed"] is True


def test_a_voiceprint_learned_from_the_wrong_person_is_learned_again_from_the_answers():
    v, p = Voices(seed=6), profile()
    for n in range(4):
        p.observe(v.sample("clinician", 3.0), ref(n), eligible=True)  # the clinician answered first
    assert p.state == "learned"
    for n in range(4, 12):
        p.observe(v.sample("patient", 2.5), ref(n), eligible=True)
        if p.relearned:
            break
    assert p.relearned == 1 and p.state == "learned"
    assert p.label(v.sample("patient").embedding, 2.0).label == "patient"
    assert p.label(v.sample("clinician").embedding, 2.0).label == "other"


def test_reset_drops_everything_learned_and_tells_the_listeners():
    v, p = Voices(), profile()
    seen: list[dict] = []
    p.listeners.append(seen.append)
    for n in range(4):
        p.observe(v.sample("patient", 3.0), ref(n), eligible=True)
    assert seen[-1]["state"] == "learned"
    p.reset()
    assert p.state == "learning" and seen[-1] == {"state": "learning", "speechMs": 0, "targetMs": 10000, "mixed": False, "relearned": 0}
    assert p.score(v.sample("patient").embedding) is None


def test_without_a_model_nothing_is_judged():
    p = sv.VoiceProfile(None, None)
    assert p.state == "off" and p.snapshot()["state"] == "off"
    assert p.observe(Voices().sample("x"), ref(0), eligible=True) == (sv.Verdict("unknown", None), [])


def test_the_snapshot_and_the_events_never_carry_the_voiceprint():
    v, p = Voices(), profile()
    sent: list[tuple[str, dict]] = []
    link = sv.VoiceLink(p, "c1", lambda kind, fields: sent.append((kind, fields)))
    for n in range(5):
        link.observe(v.sample("patient", 3.0), n, n * 1000, n * 1000 + 900, eligible=True)
    long = v.sample("patient", 4.0)
    long.windows = [(0.0, 1.5, 1.4, v.sample("patient").embedding), (0.75, 2.25, 1.4, v.sample("clinician").embedding), (1.5, 3.0, 1.4, v.sample("clinician").embedding)]
    long.duration_s = 3.2
    assert link.observe(long, 9, 20_000, 23_200, eligible=False) == "mixed"
    kinds = {kind for kind, _ in sent}
    assert kinds == {"patient.voice_segment"}
    last = sent[-1][1]
    assert last["spans"][0] == {"startMs": 20_000, "endMs": 21_125, "label": "patient"}
    assert last["spans"][-1]["label"] == "other" and last["spans"][-1]["endMs"] == 23_200 and last["mixed"] is True
    blob = json.dumps(sent) + json.dumps(p.snapshot())
    assert len(blob) < 6000  # labels, times and scores: no 512-number vector anywhere
    for _, fields in sent:
        assert set(fields) == {"connectionId", "segment", "startMs", "endMs", "label", "score", "mixed", "spans"}


def test_a_turn_is_named_by_the_voices_of_its_segments():
    assert sv.turn_speaker([]) is None and sv.turn_speaker(["unknown"]) is None
    assert sv.turn_speaker(["patient", "patient"]) == "patient"
    assert sv.turn_speaker(["patient", "uncertain"]) == "uncertain"
    assert sv.turn_speaker(["other", "other", "unknown"]) == "other"
    assert sv.turn_speaker(["patient", "other"]) == "mixed"
    assert sv.turn_speaker(["mixed"]) == "mixed"


def test_another_voice_never_enters_the_patients_measures():
    meter = SpeechMeter(Clock())
    meter.add(measure(articulation_s=0.8), stop_at=101.0, transcribed=True, speaker="patient")
    meter.add(measure(articulation_s=2.5), stop_at=105.0, transcribed=True, speaker="other")
    summary, speaker = meter.take_turn()
    assert speaker == "mixed" and summary["segments"] == 1 and summary["articulationMs"] == 800
    meter.add(measure(), stop_at=110.0, transcribed=True, speaker="other")
    assert meter.take_turn() == (None, "other")
    only_labels = SpeechMeter(Clock(), measures=False)
    only_labels.add(None, stop_at=None, transcribed=True, speaker="patient")
    assert only_labels.take_turn() == (None, "patient")


def test_enrollment_only_takes_speech_that_began_after_the_assistant_was_heard():
    clock = Clock()
    meter = SpeechMeter(clock)
    assert meter.answering(100.0) is False  # nothing heard yet
    clock.now = 100.0
    meter.heard()
    assert meter.answering(101.0) is True and meter.answering(99.0) is False
    clock.now = 103.0
    meter.began()
    assert meter.answering(104.0) is False  # over the next utterance
    assert meter.answering(None) is False


# --- the STT hook: where a segment lies in the connection's audio --------------------------------


class _Base:
    async def process_frame(self, frame, direction):
        return None


class Probe(SpeechMeasuring, _Base):
    pass


class Recorder:
    def __init__(self):
        self.profile = profile()
        self.calls: list[tuple] = []

    def observe(self, sample, segment, start_ms, end_ms, *, eligible):
        self.calls.append((segment, start_ms, end_ms, eligible))
        return "patient"


def test_a_segment_is_placed_on_the_connections_audio_by_the_samples_received_before_its_stop():
    async def run():
        stt = Probe()
        stt.voice = Recorder()  # type: ignore[assignment]
        stt.meter = SpeechMeter()
        for _ in range(250):  # 5 s of 20 ms frames
            await stt.process_frame(InputAudioRawFrame(audio=b"\x00\x00" * 320, sample_rate=16000, num_channels=1), None)
        stt._segment_count = 3
        await stt.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=0.0), None)
        stt._transcribing_segment = 3
        sample = sv.VoiceSample(None, 1.5, 2.0, lead_s=0.3)

        async def done():
            return None, sample

        await stt._report_measure(asyncio.ensure_future(done()), transcribed=True, logprobs=[])
        return stt

    stt = asyncio.run(run())
    assert stt.voice.calls == [(3, 3000, 5000, False)]  # ended at 5 s of audio, began its 2 s earlier
    assert stt.meter._segments[-1].speaker == "patient"


# --- configuration ---------------------------------------------------------------------------------


def test_speaker_separation_settings_are_validated():
    base = {"CONVERSATION_INTERNAL_TOKEN": TOKEN}
    s = load_settings(base)
    assert s.speaker_separation is True and s.speaker_model_repo == sv.DEFAULT_MODEL_REPO
    assert (s.speaker_patient_threshold, s.speaker_other_threshold, s.speaker_enroll_secs) == (0.45, 0.25, 10.0)
    assert load_settings({**base, "SPEAKER_SEPARATION": "false"}).speaker_separation is False
    with pytest.raises(ConfigError):
        load_settings({**base, "SPEAKER_PATIENT_THRESHOLD": "0.2", "SPEAKER_OTHER_THRESHOLD": "0.3"})
    with pytest.raises(ConfigError):
        load_settings({**base, "SPEAKER_ENROLL_SECS": "2"})


# --- through the service ---------------------------------------------------------------------------


class VoiceSTT(FakeSTT):
    """The fake STT with the hooks of the real one: on the first audio it judges one segment, another voice."""

    meter = None
    voice = None
    sample = None

    async def process_frame(self, frame, direction):
        if isinstance(frame, InputAudioRawFrame) and not self.sent and self.voice is not None:
            self.sent = True
            await self.push_frame(VADUserStartedSpeakingFrame(start_secs=0.0, timestamp=0.0))
            label = self.voice.observe(self.sample, 0, 1000, 4000, eligible=False)
            self.meter.add(measure(), stop_at=None, transcribed=True, logprobs=[-0.3], speaker=label)
            await self.push_frame(TranscriptionFrame(text=self.text, user_id="u", timestamp="t", finalized=True))
            await self.push_frame(VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=0.0))
            return
        await super().process_frame(frame, direction)


class VoiceProviders(FakeProviders):
    def __init__(self, *a, embedder=None, **kw):
        super().__init__(*a, **kw)
        self.voice_embedder = embedder
        self.sample = None

    async def stt(self):
        stt = VoiceSTT(self.stt_text)
        stt.sample = self.sample
        return stt


def test_node_gets_the_enrollment_state_the_segment_label_and_the_turns_speaker():
    v = Voices(seed=9)
    providers = VoiceProviders(FakeTTSEngine(), [["no"]], stt_text="Ponga los vasos", embedder=object())
    providers.sample = v.sample("clinician", 3.0)
    settings = Settings(token=TOKEN, user_turn_grace_secs=0.05)
    app = create_app(settings, PipecatEngine(settings, providers))
    with TestClient(app) as c:
        protocol_session(c)
        voice = app.state.manager.session.voice
        for n in range(4):
            voice.observe(v.sample("patient", 3.0), ref(n), eligible=True)
        frames: list = []
        with c.websocket_connect(url(), headers=H) as ws:
            read_until(ws, is_msg("media.ready", connectionId="c1"), frames)
            assert read_until(ws, is_msg("voice.profile", state="learned"), frames)
            ws.send_bytes(b"\x01\x00" * 320)
            assert read_until(ws, is_msg("patient.transcript"), frames)
            if not any(f[0] == "msg" and f[1]["type"] == "patient.voice_segment" for f in frames):
                assert read_until(ws, is_msg("patient.voice_segment"), frames)
        reset = c.post(f"/internal/sessions/{EID}/voice-profile", headers=H, json={"requestId": "r1", "generation": 1, "action": "reset"})
        assert reset.status_code == 200 and reset.json()["state"] == "learning"
    segment = next(f[1] for f in frames if f[0] == "msg" and f[1]["type"] == "patient.voice_segment")
    assert segment["label"] == "other" and segment["connectionId"] == "c1" and segment["startMs"] == 1000
    transcript = next(f[1] for f in frames if f[0] == "msg" and f[1]["type"] == "patient.transcript")
    assert transcript["speaker"] == "other" and "speech" not in transcript  # another voice: no measures at all


def test_without_separation_there_is_no_profile_and_reset_is_refused():
    settings = Settings(token=TOKEN, speaker_separation=False)
    app = create_app(settings, PipecatEngine(settings, VoiceProviders(FakeTTSEngine(), [["no"]], embedder=object())))
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        assert app.state.manager.session.voice is None
        r = c.post(f"/internal/sessions/{EID}/voice-profile", headers=H, json={"requestId": "r1", "generation": 1, "action": "reset"})
        assert r.status_code == 409 and r.json() == {"code": "NOT_SUPPORTED"}


def test_a_model_that_did_not_load_leaves_the_profile_off_and_the_voiceprint_goes_with_the_session():
    settings = Settings(token=TOKEN)
    app = create_app(settings, PipecatEngine(settings, VoiceProviders(FakeTTSEngine(), [["no"]], embedder=None)))
    with TestClient(app) as c:
        assert c.post("/internal/sessions", headers=H, json=create_body()).status_code == 200
        voice = app.state.manager.session.voice
        assert voice is not None and voice.state == "off"
        stop = c.post(f"/internal/sessions/{EID}/controls", headers=H, json={"requestId": "s1", "generation": 1, "action": "stop"})
        assert stop.status_code == 200 and app.state.manager.session is None and voice._print is None and not voice.listeners


# --- tracks of a recording -------------------------------------------------------------------------


def stereo_recording(seconds=4.0, rate=48000, container="webm", codec="libopus") -> bytes:
    """Left: a 300 Hz tone; right: a 900 Hz tone. Both all along."""
    import av

    t = np.arange(int(seconds * rate)) / rate
    left = 0.3 * np.sin(2 * np.pi * 300 * t)
    right = 0.3 * np.sin(2 * np.pi * 900 * t)
    pcm = (np.stack([left, right]) * 32767).astype(np.int16)
    out = io.BytesIO()
    with av.open(out, mode="w", format=container) as c:
        stream = c.add_stream(codec, rate=rate, layout="stereo")
        for start in range(0, pcm.shape[1], 960):
            chunk = np.ascontiguousarray(pcm[:, start : start + 960].T.reshape(1, -1))
            frame = av.AudioFrame.from_ndarray(chunk, format="s16", layout="stereo")
            frame.sample_rate = rate
            for packet in stream.encode(frame):
                c.mux(packet)
        for packet in stream.encode(None):
            c.mux(packet)
    return out.getvalue()


def wav_samples(data: bytes) -> np.ndarray:
    with wave.open(io.BytesIO(data)) as w:
        assert (w.getnchannels(), w.getframerate(), w.getsampwidth()) == (1, 16000, 2)
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float64) / 32768


def rms(x):
    return float(np.sqrt(np.mean(x * x))) if len(x) else 0.0


def test_the_three_tracks_of_a_recording_split_the_microphone_by_the_patients_spans():
    data = stereo_recording()
    spans = [(1000, 2000)]
    patient = wav_samples(render_track(data, "patient", spans))
    other = wav_samples(render_track(data, "other", spans))
    assistant = wav_samples(render_track(data, "assistant", spans))
    assert abs(len(patient) - 4 * 16000) < 1600
    ms = lambda a, b: slice(int(a * 16), int(b * 16))  # noqa: E731
    assert rms(patient[ms(1100, 1900)]) > 0.15 and rms(patient[ms(2300, 3500)]) < 0.01
    assert rms(other[ms(1100, 1900)]) < 0.01 and rms(other[ms(2300, 3500)]) > 0.15
    spectrum = np.abs(np.fft.rfft(assistant[ms(500, 3500)]))
    assert np.argmax(spectrum) * 16000 / len(assistant[ms(500, 3500)]) == pytest.approx(900, abs=10)


def test_a_mono_recording_has_no_assistant_track_and_garbage_is_refused():
    import av

    out = io.BytesIO()
    with av.open(out, mode="w", format="webm") as c:
        stream = c.add_stream("libopus", rate=48000, layout="mono")
        frame = av.AudioFrame.from_ndarray(np.zeros((1, 9600), dtype=np.int16), format="s16", layout="mono")
        frame.sample_rate = 48000
        for packet in list(stream.encode(frame)) + list(stream.encode(None)):
            c.mux(packet)
    with pytest.raises(TrackError, match="MONO_RECORDING"):
        render_track(out.getvalue(), "assistant", [])
    assert len(wav_samples(render_track(out.getvalue(), "patient", []))) > 0
    with pytest.raises(TrackError, match="UNREADABLE"):
        render_track(b"not audio at all" * 10, "patient", [])


def test_spans_are_merged_and_the_request_framing_is_checked():
    assert merge_spans([(5, 9), (0, 3), (2, 4), (9, 9), (8, 12)]) == [(0, 4), (5, 12)]
    meta = json.dumps({"track": "patient", "patient": []}).encode()
    assert parse_request(struct.pack(">I", len(meta)) + meta + b"abc") == ({"track": "patient", "patient": []}, b"abc")
    for bad in (b"", struct.pack(">I", 999) + b"{}", struct.pack(">I", 2) + b"[]"):
        with pytest.raises(TrackError):
            parse_request(bad)


def test_the_track_endpoint_renders_one_track_and_rejects_bad_requests():
    settings = Settings(token=TOKEN)
    app = create_app(settings, PipecatEngine(settings, FakeProviders(FakeTTSEngine(), [["no"]])))
    data = stereo_recording(2.0)
    with TestClient(app) as c:
        meta = json.dumps({"track": "other", "patient": [{"startMs": 0, "endMs": 500}]}).encode()
        r = c.post("/internal/recordings/track", headers=H, content=struct.pack(">I", len(meta)) + meta + data)
        assert r.status_code == 200 and r.headers["content-type"] == "audio/wav"
        assert rms(wav_samples(r.content)[16 * 50 : 16 * 450]) < 0.01  # past the 10 ms fade at the very start
        meta = json.dumps({"track": "everything"}).encode()
        assert c.post("/internal/recordings/track", headers=H, content=struct.pack(">I", len(meta)) + meta + data).status_code == 422
        assert c.post("/internal/recordings/track", content=b"x").status_code == 401


# --- the real model with two synthetic voices (optional) -------------------------------------------


def _cached_model() -> bool:
    try:
        from huggingface_hub import try_to_load_from_cache

        return isinstance(try_to_load_from_cache(sv.DEFAULT_MODEL_REPO, sv.DEFAULT_MODEL_FILE), str)
    except Exception:
        return False


PHRASES = [
    "Hoy he desayunado café con leche y unas tostadas.",
    "Me gusta pasear por el parque cuando hace buen tiempo.",
    "Los platos están en el armario de la izquierda.",
    "Ya he puesto el mantel y las servilletas en la mesa.",
    "Mi hermana vive en un pueblo cerca de la costa.",
    "Por las tardes suelo leer un rato antes de cenar.",
    "Ahora voy a colocar los vasos junto a los platos.",
]


def _say(voice: str, text: str, path) -> np.ndarray:
    subprocess.run(["say", "-v", voice, "--file-format=WAVE", "--data-format=LEI16@16000", "-o", str(path), text], check=True, timeout=60)
    with wave.open(str(path)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768


@pytest.mark.skipif(shutil.which("say") is None or not _cached_model(), reason="needs macOS `say` and the cached speaker model")
def test_the_real_model_learns_one_synthetic_voice_and_tells_it_from_another(tmp_path):
    embedder = sv.load_embedder()
    p = sv.VoiceProfile(sv.VoiceConfig(), embedder)
    silence = np.zeros(4000, dtype=np.float32)

    def segment(voice, text, n):
        audio = np.concatenate([silence, _say(voice, text, tmp_path / f"{n}.wav"), silence])
        return sv.measure_voice(embedder, audio)

    for n, text in enumerate(PHRASES[:5]):
        p.observe(segment("Mónica", text, n), ref(n), eligible=True)
    assert p.state == "learned"
    assert p.label(*_e(segment("Mónica", PHRASES[5], 10))).label == "patient"
    assert p.label(*_e(segment("Eddy (Español (España))", PHRASES[6], 11))).label == "other"


def _e(sample: sv.VoiceSample):
    return sample.embedding, sample.speech_s
