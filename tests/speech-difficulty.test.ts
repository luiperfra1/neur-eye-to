import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DifficultyMonitor, turnMarkers } from '../server/speech/difficulty';
import { phoneticKey, resolveSoundAlikes } from '../server/speech/sound-alike';
import { measureText } from '../server/speech/text';
import type { SpeechSummary } from '../shared/speech';

const acoustic = (over: Partial<SpeechSummary> = {}): SpeechSummary => ({
  v: 1,
  segments: 1,
  voicedSegments: 1,
  transcribedSegments: 1,
  speechMs: 2000,
  articulationMs: 1800,
  pauses: 0,
  pauseMs: 0,
  pauseMaxMs: 0,
  longPauses: 0,
  latencyMs: 800,
  overlap: false,
  f0Frames: 120,
  f0SdSt: 2.5,
  hnrDb: 12,
  levelFrames: 180,
  levelSdDb: 6,
  snrDb: 30,
  asrLogprob: -0.3,
  nuclei: 9,
  emsMs: 2000,
  emsSlow: 0.65,
  emsSyllabic: 0.25,
  emsFast: 0.1,
  ...over,
});

// Values measured on the three sessions of a patient with a communication disorder (dysarthria in 007 and 010,
// fluent paraphasic speech in 005) and on the synthetic voice of the assistant.
test('speech difficulty: the dysarthric answers of the real sessions are flagged by how they sound', () => {
  // «Yo no veo la nevera»: 4.7 s of articulation, slow-band modulation 0.88.
  const nevera = turnMarkers({ acoustic: acoustic({ articulationMs: 4670, speechMs: 5600, nuclei: 13, emsMs: 5600, emsSlow: 0.88 }), text: measureText('Yo no veo la nevera.'), shortAnswer: false });
  assert.deepEqual(nevera, ['slow_modulation', 'slow_rate']);
  // A single «tres» stretched over 1.3 s.
  const tres = turnMarkers({ acoustic: acoustic({ articulationMs: 1330, speechMs: 1600, nuclei: 4, emsMs: 1600, emsSlow: 0.89 }), text: measureText('3'), shortAnswer: true });
  assert.deepEqual(tres, ['slow_modulation', 'slow_rate']);
  // «Tengo un… dos»: a 1.9 s search inside a short answer.
  const dos = turnMarkers({ acoustic: acoustic({ articulationMs: 3330, speechMs: 3900, pauses: 1, pauseMs: 1900, pauseMaxMs: 1900, nuclei: 10, emsMs: 3900, emsSlow: 0.87 }), text: measureText('Tengo un... dos.'), shortAnswer: true });
  assert.deepEqual(dos, ['slow_modulation', 'slow_rate', 'long_pause']);
});

test('speech difficulty: fluent speech, the synthetic voice and paraphasias alone raise nothing', () => {
  // The assistant: 6.8 s, 45 syllables, slow-band share 0.67.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 6800, nuclei: 25, emsMs: 8100, emsSlow: 0.67 }), text: measureText('Hola, le doy la bienvenida. Soy Sergio y voy a acompañarle durante toda la actividad.'), shortAnswer: false }), []);
  // Fluent aphasia: «Ahora estoy hablando que vivo bien» is fast and rhythmic; what it says is not judged here.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 1250, nuclei: 6, emsMs: 1700, emsSlow: 0.64 }), text: measureText('Ahora estoy hablando que vivo bien.'), shortAnswer: false }), []);
  // A long pause while searching memory is thinking, not a speech sign.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ pauseMaxMs: 2500 }), text: measureText('Pues desayuné y salí a pasear'), shortAnswer: false }), []);
  // A turn without voice says nothing.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ voicedSegments: 0, articulationMs: 0 }), text: null, shortAnswer: true }), []);
});

test('speech difficulty: rushed answers and repeated sounds are flagged; emphasis and short phrases are not', () => {
  const quick = 'Pues mire, ahora mismo me encuentro bastante bien, gracias.'; // 18 syllables
  // In 1.8 s of articulation it is 10 syl/s; in 2.8 s, 6.4.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 1800 }), text: measureText(quick), shortAnswer: false }), ['fast_rate']);
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 2800 }), text: measureText(quick), shortAnswer: false }), []);
  // Under 1.5 s the cut of the first and last sounds decides the rate: not judged.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 1400 }), text: measureText('Ahora mismo me encuentro bien.'), shortAnswer: false }), []);
  // Heard by the voice service, though the recognizer wrote it clean.
  const heard = acoustic({ articulationMs: 1600, repeats: 1, repeatMs: 900 });
  assert.deepEqual(turnMarkers({ acoustic: heard, text: measureText('Tengo frío en las manos.'), shortAnswer: false }), ['sound_repetition']);
  // Written by the recognizer, whatever the voice service heard.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 1600 }), text: measureText('Ta ta ta tengo frío en las manos.'), shortAnswer: false }), ['sound_repetition']);
  // An emphatic «no, no, no» explains what was heard.
  assert.deepEqual(turnMarkers({ acoustic: acoustic({ articulationMs: 700, repeats: 1, repeatMs: 700 }), text: measureText('No, no, no.'), shortAnswer: true }), []);
  // Two voice points in one answer are enough to listen with more patience.
  const m = new DifficultyMonitor();
  assert.equal(m.add('t1', turnMarkers({ acoustic: acoustic({ articulationMs: 1800, repeats: 1 }), text: measureText(quick), shortAnswer: false })), true);
  assert.deepEqual(m.reasons(), ['fast_rate', 'sound_repetition']);
});

test('speech difficulty: without a transcript the rate comes from the voiced nuclei, and failure to understand is noted', () => {
  const untranscribed = turnMarkers({ acoustic: acoustic({ transcribedSegments: 0, articulationMs: 2000, nuclei: 5, emsMs: 900 }), text: null, shortAnswer: true });
  assert.deepEqual(untranscribed, ['slow_rate', 'unintelligible']);
  const unsure = turnMarkers({ acoustic: acoustic({ asrLogprob: -1.4, articulationMs: 530, speechMs: 900, emsMs: 0 }), text: measureText('Hola, bem.'), shortAnswer: true });
  assert.deepEqual(unsure, ['low_confidence']);
});

test('speech difficulty: the monitor needs two points and one of them from the voice, and fires once', () => {
  const m = new DifficultyMonitor();
  // What the recognizer could not do is not enough on its own (noise, another voice in the room).
  assert.equal(m.add('t1', ['low_confidence']), false);
  assert.equal(m.add('t2', ['unintelligible']), false);
  assert.equal(m.add('t3', ['long_pause']), true);
  assert.equal(m.add('t4', ['slow_rate']), false, 'already fired');
  assert.deepEqual(m.reasons().slice(0, 1).length, 1);

  // One turn with two independent voice markers is enough.
  const one = new DifficultyMonitor();
  assert.equal(one.add('t1', ['slow_modulation', 'slow_rate']), true);
  // Markers added to the same turn later (once it is interpreted) do not count it twice.
  const same = new DifficultyMonitor();
  assert.equal(same.add('t1', ['slow_rate']), false);
  assert.equal(same.add('t1', ['slow_rate']), false);
  assert.equal(same.add('t1', ['unintelligible']), true);
  same.reset();
  assert.equal(same.add('t2', ['slow_rate']), false);
});

test('sound-alike: a mispronounced closed answer becomes the word of the question it clearly is', () => {
  const pain = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco'];
  assert.equal(resolveSoundAlikes('Tre', pain), 'tres');
  assert.equal(resolveSoundAlikes('Tengo un do', pain), 'Tengo un dos');
  assert.equal(resolveSoundAlikes('sinco', pain), 'cinco');
  assert.equal(resolveSoundAlikes('zero', pain), 'cero');
  assert.equal(resolveSoundAlikes('cuatr', pain), 'cuatro');
  // «cuarto» is another word, «pero» is too far from «cero», and «un» is not «uno».
  assert.equal(resolveSoundAlikes('el cuarto, pero un poco', pain), 'el cuarto, pero un poco');
  const days = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
  assert.equal(resolveSoundAlikes('Hoy es lune', days), 'Hoy es lunes');
  assert.equal(resolveSoundAlikes('miercole', days), 'miércoles');
  assert.equal(resolveSoundAlikes('sabao', days), 'sábado');
  assert.equal(resolveSoundAlikes('juebe', days), 'jueves');
  // Already correct words and unrelated words stay as they are.
  assert.equal(resolveSoundAlikes('Hoy es martes, creo', days), 'Hoy es martes, creo');
  assert.equal(resolveSoundAlikes('imá', ['imán']), 'imán');
  assert.equal(phoneticKey('Viernes'), 'bierne');
  assert.equal(phoneticKey('cuchara'), 'kuchara');
});
