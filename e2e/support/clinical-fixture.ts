/**
 * Fictitious patient with two closed URJC evaluations, both with speech measures, for the browser test of the
 * clinical report. The QA server runs the conversation in mock mode, which measures no speech: the records are
 * written straight into its database (SQLite in WAL mode takes a second connection while the server runs). Dates are relative to today so the default 30-day
 * retention does not purge them.
 */
import { Store } from '../../server/database';
import { loadDefinition } from '../../server/protocol/definition';
import { patientInput, type Evaluation } from '../../shared/domain';
import type { Evidence, ProtocolResult, TaskResult } from '../../shared/protocol';
import type { SpeechRecord, SpeechTurn } from '../../shared/speech';

export const CLINICAL_FIXTURE = {
  patientCode: 'E2E-INF',
  patientAlias: 'Elena · informe',
  previousId: '0e2e0000-0000-4000-8000-000000000001',
  currentId: '0e2e0000-0000-4000-8000-000000000002',
};

type Voice = { rate: number; pause: number; latencyMs: number; f0Sd: number; levelSd: number; hnr: number; logprob: number; lost: number };

const definition = () => loadDefinition('urjc-actividad01');

function speech(v: Voice, turnsCount = 36): SpeechRecord {
  const questions = definition().definition.nodes.filter((n) => n.lane === 'main' && n.type === 'question');
  const turns: SpeechTurn[] = Array.from({ length: turnsCount }, (_, i) => {
    const lost = i < v.lost * 7 && i % 7 === 3;
    const speechMs = 4000 + (i % 4) * 1500;
    const syllables = Math.round((v.rate * speechMs) / 1000);
    const node = questions[i % questions.length]!;
    return {
      nodeId: node.id,
      nodeType: 'question',
      answerLength: i % 2 ? 'open' : 'short',
      memory: false,
      at: new Date().toISOString(),
      transcribed: !lost,
      acoustic: {
        v: 1,
        segments: 1,
        voicedSegments: 1,
        transcribedSegments: lost ? 0 : 1,
        speechMs,
        articulationMs: Math.round(speechMs * (1 - v.pause)),
        pauses: 2,
        pauseMs: Math.round(speechMs * v.pause),
        pauseMaxMs: Math.round(speechMs * v.pause * 0.6),
        longPauses: i % 8 === 0 ? 1 : 0,
        latencyMs: v.latencyMs + (i % 3) * 100,
        overlap: false,
        f0Frames: 180,
        f0SdSt: v.f0Sd,
        hnrDb: v.hnr,
        levelFrames: 200,
        levelSdDb: v.levelSd,
        snrDb: 28,
        asrLogprob: lost ? null : v.logprob,
      },
      text: lost ? null : { words: Math.round(syllables / 2.1), syllables, fillers: i % 5 === 0 ? 1 : 0, repetitions: 0 },
    };
  });
  return { schemaVersion: 1, turns, dropped: 0, lexical: { window: 25, windows: 90, ttrSum: 90 * 0.8, tokens: 114 } };
}

function result(marks: Array<[variable: number, nodeId: string]>, pain: number[]): ProtocolResult {
  const loaded = definition();
  const main = loaded.definition.nodes.filter((n) => n.lane === 'main');
  const at = new Date().toISOString();
  const tasks: TaskResult[] = main.map((n) => ({
    nodeId: n.id,
    visitId: `v-${n.id}`,
    phase: n.phase,
    title: n.title,
    type: n.type,
    lane: n.lane,
    status: n.type === 'motor' ? 'completed' : 'answered',
    response: null,
    resolution: n.type === 'motor' ? 'vision_observed' : null,
    repetitions: { requested: 0, automatic: 0 },
    current: false,
    score: null,
    scoreNote: 'not_configured',
  }));
  const evidence: Evidence[] = marks.map(([variable, nodeId], i) => ({
    id: `e${i}`,
    variable,
    weight: 1,
    nodeId,
    visitId: `v-${nodeId}`,
    branchId: `${nodeId}.b01`,
    status: 'observed',
    source: 'patient',
    rule: null,
    text: `Observación ficticia en ${nodeId}`,
    at,
  }));
  return {
    kind: 'protocol',
    schemaVersion: 1,
    reconstructed: false,
    protocol: {
      id: 'urjc-actividad01',
      title: loaded.definition.title,
      definitionVersion: loaded.definition.version,
      definitionHash: loaded.hash,
      interactionProfileVersion: 'e2e',
    },
    variables: loaded.definition.variables.map(({ id, name, instrument }) => ({ id, name, instrument })),
    outcome: 'completed',
    generatedAt: at,
    communicationSupport: { enabled: false, changes: [] },
    tasks,
    notReached: [],
    pain: pain.map((value, i) => ({
      nodeId: ['F0.1.dolor', '2.2.q7', 'F2.4'][i]!,
      visitId: 'v',
      index: (i + 1) as 1 | 2 | 3,
      value,
      valid: true,
      source: 'patient',
      at,
    })),
    evidence,
    omissions: [],
    answers: [],
    scoring: { status: 'not_configured', rulesVersion: null },
  };
}

function evaluation(id: string, patientId: string, daysAgo: number, r: ProtocolResult, speechRecord: SpeechRecord): Evaluation {
  const startedAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  return {
    id,
    patientId,
    patientAlias: CLINICAL_FIXTURE.patientAlias,
    patientCode: CLINICAL_FIXTURE.patientCode,
    therapist: 'Ana · QA',
    scaleId: 'urjc-actividad01',
    scaleTitle: r.protocol.title,
    scaleVersion: r.protocol.definitionVersion,
    status: 'completed',
    assistantState: 'ended',
    startedAt,
    endedAt: new Date(Date.parse(startedAt) + 900_000).toISOString(),
    durationSeconds: 900,
    notes: '',
    storeTranscript: false,
    messages: [],
    promptVersion: 'e2e',
    result: r,
    revision: 1,
    conversationMode: 'pipecat',
    speech: speechRecord,
  };
}

/** Writes the fixture into the database at `path` (once: an existing fixture patient is left as it is). */
export function seedClinicalFixture(path: string) {
  const store = new Store(path);
  try {
    if (store.patients().some((p) => p.code === CLINICAL_FIXTURE.patientCode)) return;
    const patient = store.savePatient(
      patientInput.parse({
        code: CLINICAL_FIXTURE.patientCode,
        alias: CLINICAL_FIXTURE.patientAlias,
        ageRange: '60–79',
        context: 'Caso ficticio para la prueba del informe clínico.',
        observations: '',
        difficulties: [],
        adaptations: [],
      }),
      'system',
    );
    // Slower, more pauses, longer latency and flatter pitch in the current one: the mood profile moves.
    const before = { rate: 4.6, pause: 0.16, latencyMs: 1100, f0Sd: 2.6, levelSd: 6.2, hnr: 15, logprob: -0.22, lost: 1 };
    const now = { rate: 3.9, pause: 0.25, latencyMs: 1700, f0Sd: 1.9, levelSd: 5.4, hnr: 14.6, logprob: -0.24, lost: 1 };
    store.insertEvaluation(evaluation(CLINICAL_FIXTURE.previousId, patient.id, 20, result([[1, 'F3.1'], [7, '1.1']], [1, 1, 0]), speech(before)), 'system');
    store.insertEvaluation(
      evaluation(CLINICAL_FIXTURE.currentId, patient.id, 2, result([[1, 'F3.1'], [1, '6.3'], [7, '1.1'], [16, 'F2.5.ganas']], [2, 3, 2]), speech(now)),
      'system',
    );
  } finally {
    store.close();
  }
}
