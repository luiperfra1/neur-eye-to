// Authoring tool: turns the URJC package annex (urjc-fuentes.json) into the typed graph that Node
// executes. Source strings are interpreted here, once, and the result is validated at load time.
// Usage: node scripts/build-urjc-definition.mjs <path to urjc-fuentes.json>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const input = process.argv[2];
if (!input) throw new Error('Usage: build-urjc-definition.mjs <urjc-fuentes.json>');
const src = JSON.parse(readFileSync(input, 'utf8'));
const out = resolve(import.meta.dirname, '../config/protocols/urjc-actividad01.v1.json');

const clean = (t) =>
  t
    .replace(/[“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const steps = src.steps;
const byId = new Map(steps.map((s) => [s.id, s]));
const prefixes = { 'F0.3': 'F0.3.dia', 'F0.4': 'F0.4.sopa', 'F2.3': 'F2.3.compania', 'F2.5': 'F2.5.ganas' };
const parentOf = (s) => s.parentMotorStep ?? null;
const phaseOf = (id) => (id.startsWith('F0') ? 0 : id.startsWith('F2') ? 2 : id.startsWith('F3') ? 3 : /^[1-7]/.test(id) ? 1 : 2);

// Rows whose Word text lets the patient's own words resolve the branch (the rest need vision or the therapist).
const verbalUnable = new Set(['1.1.b03', '1.2.b03', '2.1.b02', '3.1.b02', '3.2.b02', '4.1.b02', '5.1.b03', '5.2.b03', '6.1.b02']);
const visionRows = new Set(['1.3.b03', '3.1.b03', '3.2.b03', '5.2.b02', '6.1.b03']);

function target(step, b) {
  const n = b.nextSource.trim();
  if (!n) return { to: null };
  if (n === 'DETENER ACTIVIDAD') return { to: 'STOP' };
  if (n === 'FIN') return { to: 'COMPLETED' };
  if (n === 'Esperar 10 s' || n.startsWith('Esperar 10 s')) return { to: null };
  if (step.defaultNext === 'WAIT_PARENT') return { to: 'WAIT_PARENT' };
  if (/^(→ (Locución|Pregunta) \d|Sigue con)/.test(n)) return { to: step.defaultNext };
  const m = n.match(/^→ (?:Paso )?([F\d][\w.]*)/);
  if (!m) throw new Error(`Unparseable target ${step.id}: ${n}`);
  const id = byId.has(m[1]) ? m[1] : prefixes[m[1]];
  if (!id || !byId.has(id)) throw new Error(`Unknown target ${step.id}: ${m[1]}`);
  return { to: id };
}

function classify(step, b, index) {
  const c = b.conditionSource;
  const key = `${step.id}.${b.id.split('.').pop()}`;
  if (!c.trim()) return { trigger: 'observation', evidence: 'vision' };
  if (/Pide que se lo repita/.test(c)) return { trigger: 'repeat', evidence: 'verbal' };
  if (/tras la 2\.ª/.test(c)) return { trigger: 'silence_final', evidence: step.executionKind === 'motor' ? 'vision' : 'verbal' };
  if (/\(2\.ª vez\)/.test(c)) return { trigger: 'silence2', evidence: step.executionKind === 'motor' ? 'vision' : 'verbal' };
  if (/\(1\.ª vez\)/.test(c)) return { trigger: 'silence1', evidence: step.executionKind === 'motor' ? 'vision' : 'verbal' };
  if (/muy mal o no quiere seguir/.test(c)) return { trigger: 'stop', evidence: 'verbal' };
  if (step.executionKind === 'motor' && index === 0) return { trigger: 'complete', evidence: 'vision' };
  if (visionRows.has(key)) return { trigger: step.defaultNext && b.nextSource.startsWith('Esperar') ? 'observation' : 'answer', evidence: 'vision' };
  if (verbalUnable.has(key)) return { trigger: 'answer', evidence: key === '1.2.b03' ? 'either' : 'verbal' };
  return { trigger: 'answer', evidence: 'verbal' };
}

// Deterministic hint used by the classifier; it never decides the destination.
function match(c) {
  if (/Responde un número/.test(c)) return 'number';
  if (/Dice un día/.test(c)) return 'day';
  if (/^Responde solo “Sí”/.test(c)) return 'yes_only';
  if (/No quiere responder|no quiere hablar|prefiere no hablar/.test(c)) return 'refuse';
  if (/no sabe|no se acuerda|no entiende|ininteligible|“no sé”|no me acuerdo/.test(c)) return 'unknown';
  if (/Responde cualquier cosa/.test(c)) return 'any';
  if (/Responde afirmativamente|Dice que tiene ganas|Confirma/.test(c)) return 'yes';
  if (/Responde negativamente u otra cosa/.test(c)) return 'no_or_other';
  if (/Responde negativamente|Dice que no tiene ganas|Responde “No”/.test(c)) return 'no';
  const w = c.match(/Dice “([^”]+)”|Responde “([^”]+)”/);
  if (w) return `word:${(w[1] ?? w[2]).replace(/^el /, '').replace(/ personas$/, '').toLowerCase()}`;
  return 'other';
}

function marks(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const header = [];
  const found = [];
  for (const line of lines) {
    const parts = line.split(/\s*\|\s*/);
    let hit = false;
    for (const part of parts) {
      const m = part.match(/^(\d{1,2})(\*?)\s·\s(.+)$/);
      if (!m) continue;
      hit = true;
      found.push({ variable: Number(m[1]), weight: m[2] ? 0.5 : 1, text: m[3].trim(), condition: header.join(' ') || null });
    }
    if (!hit) {
      if (found.length) found.at(-1).text += ` ${line}`;
      else header.push(line);
    }
  }
  const rule = header.find((h) => /^Regla R\d/.test(h))?.replace('Regla ', '') ?? null;
  return { rule, marks: found.map((m) => ({ ...m, text: clean(m.text) })) };
}

const branchOut = (step, b, index) => {
  const kind = classify(step, b, index);
  if (kind.trigger === 'answer' && !target(step, b).to) kind.trigger = 'clarify';
  const reply = clean(b.assistantResponseSource);
  const silent = /^—/.test(reply) || b.speechPolicy === 'silent';
  const repeatReply = /\[Repite la locución\]/.test(reply);
  const placeholder = /\[Frase de aclaración/.test(reply);
  const { to } = target(step, b);
  const m = marks(b.observationsSource ?? '');
  return {
    id: b.id,
    ...kind,
    match: ['answer', 'clarify'].includes(kind.trigger) ? match(b.conditionSource) : null,
    description: clean(b.conditionSource),
    reply: silent || placeholder || repeatReply ? null : reply,
    silent,
    placeholder,
    to: kind.trigger === 'observation' && !to ? null : to,
    jump: Boolean(to) && !['WAIT_PARENT', 'STOP'].includes(to) && to !== step.defaultNext,
    rule: m.rule,
    marks: m.marks,
    observationsSource: b.observationsSource,
    conditionSource: b.conditionSource,
    nextSource: b.nextSource,
    sourceRef: b.sourceRef,
  };
};

const nodes = steps.map((s) => {
  const branches = s.branches.map((b, i) => branchOut(s, b, i));
  const reps = (t) => branches.find((b) => b.trigger === t)?.reply ?? null;
  const type = s.executionKind === 'motor' ? 'motor' : /pain/.test(s.kind) ? 'pain' : 'question';
  return {
    id: s.id,
    phase: phaseOf(s.id),
    title: s.title,
    lane: s.lane === 'dialogue' ? 'dialogue' : 'main',
    type,
    parent: parentOf(s),
    utterance: clean(s.utteranceDraft),
    repetition1: reps('silence1'),
    repetition2: reps('silence2'),
    next: s.defaultNext,
    branches,
    notes: s.sourceNotes ?? [],
    source: { locutionTable: s.sourceLocutionTableIndex, pdfPages: s.sourcePdfPages ?? [] },
  };
});

const definition = {
  schemaVersion: 1,
  protocolId: 'urjc-actividad01',
  version: '1.0.0',
  title: 'Protocolo URJC · Poner la mesa',
  assistantName: 'Marta',
  repeatLead: 'Claro, se lo repito.', // R5 of the Word
  strictMode: false,
  window: { responseMs: 10000, automaticRepetitions: 2 },
  source: { file: src.sourceFileName, sha256: src.sourceSha256, priority: src.sourcePriority },
  start: 'F0.1.saludo',
  variables: src.variableTable.slice(1).map(([n, name, instrument, steps]) => ({ id: Number(n), name, instrument, steps })),
  routes: src.routeTable.slice(1).map(([id, description, step]) => ({ id, description, step })),
  dualTasks: src.dualTasks.map((d) => ({
    parent: d.parent,
    trigger: d.trigger,
    children: d.children,
    triggerLabel:
      { at_drawer_1: 'llegada al cajón 1', opening_cabinet_2: 'apertura del armario 2', at_cutlery_drawer: 'llegada al cajón de cubiertos', at_cabinet_2: 'llegada al armario 2' }[d.trigger] ?? d.trigger,
  })),
  nodes,
};
const body = JSON.stringify(definition, null, 2) + '\n';
writeFileSync(out, body);
console.log(`${nodes.length} nodes, ${nodes.reduce((n, x) => n + x.branches.length, 0)} branches, sha256 ${createHash('sha256').update(body).digest('hex')}`);
