// Authoring tool: merges the UAH protocol document (ADL_v2, extracted by scripts/extract-uah-adl.py) into the
// executable definition. It is idempotent: run it after scripts/build-urjc-definition.mjs, or on its own.
// Usage: node scripts/apply-uah-adl.mjs [config/protocols/sources/uah-adl-v2.json] [--check]
//
// What it takes from the UAH document: the scoring criterion of every mark, the texts that changed (F0.2, 3.2, 5.2,
// 7.1), the UAH code of each step, the names of phases and steps, the cross-cutting rules (R1–R5), the excluded
// population and the dependencies between steps. Branch structure stays the Word's, except where noted below.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const annexPath = args.find((a) => !a.startsWith('--')) ?? resolve(root, 'config/protocols/sources/uah-adl-v2.json');
const defPath = resolve(root, 'config/protocols/urjc-actividad01.v1.json');
const annex = JSON.parse(readFileSync(annexPath, 'utf8'));
const def = JSON.parse(readFileSync(defPath, 'utf8'));
const before = JSON.stringify(def);
const nodes = new Map(def.nodes.map((n) => [n.id, n]));
const changes = [];

const CODE_TO_NODE = {
  'F0.1.L1': 'F0.1.saludo',
  'F0.1.L2': 'F0.1.dolor',
  'F0.2': 'F0.2',
  'F0.3.L1': 'F0.3.dia',
  'F0.3.L2': 'F0.3.manana',
  'F0.4.L1': 'F0.4.sopa',
  'F0.4.L2': 'F0.4.pan',
  'F0.4.L3': 'F0.4.explicacion',
  'F1.1.1': '1.1',
  'F1.1.2': '1.2',
  'F1.1.3': '1.3',
  'F1.2.1': '2.1',
  'F1.3.1.L1': '3.1',
  'F1.3.1.L2': '3.1.personas',
  'F1.3.2': '3.2',
  'F1.4.1': '4.1',
  'F1.5.1': '5.1',
  'F1.5.2': '5.2',
  'F1.6.1': '6.1',
  'F1.6.2': '6.2',
  'F1.6.3': '6.3',
  'F1.6.4': '6.4',
  'F1.7.1': '7.1',
  'F2.1': 'F2.1',
  'F2.2': 'F2.2',
  'F2.3.L1': 'F2.3.compania',
  'F2.3.L2': 'F2.3.salir',
  'F2.4': 'F2.4',
  'F2.5.L1': 'F2.5.ganas',
  'F2.5.L2': 'F2.5.esfuerzo',
  'F3.1': 'F3.1',
};
for (let i = 1; i <= 7; i++) CODE_TO_NODE[`F1.2.2.L${i}`] = `2.2.q${i}`;
for (let i = 1; i <= 4; i++) CODE_TO_NODE[`F1.4.2.L${i}`] = `4.2.q${i}`;

const norm = (s) =>
  (s ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[“”"'‘’«»().,;:¿?¡!…\-—–·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** A reply cell that is a real phrase (not «— (no dice nada…)», «[Repite la locución]» or «[Frase de aclaración…]»). */
const spoken = (r) => !!r && !r.startsWith('—') && !r.includes('[');
const set = (obj, key, value, what) => {
  if (JSON.stringify(obj[key]) === JSON.stringify(value)) return;
  changes.push(what);
  obj[key] = value;
};

// ---------- Step by step ----------
const groups = annex.detail.filter((g) => g.utterance);
const mapped = new Set();
for (const g of groups) {
  const id = CODE_TO_NODE[g.code];
  const node = id && nodes.get(id);
  if (!node) throw new Error(`UAH ${g.code}: no node for it`);
  mapped.add(id);
  set(node, 'code', g.code, `${id}: code ${g.code}`);
  const p = g.code.match(/^F1\.(\d)\./);
  if (p) set(node, 'step', `P${p[1]}`, `${id}: step P${p[1]}`);
  if (norm(node.utterance) !== norm(g.utterance)) set(node, 'utterance', g.utterance, `${id}: utterance`);
  if (id === 'F0.2') magnet(node, g);
  const used = new Set();
  for (const ub of g.branches) {
    const b =
      node.branches.find((x) => !used.has(x.id) && norm(x.description) === norm(ub.condition)) ??
      node.branches.find((x) => !used.has(x.id) && norm(x.description).slice(0, 18) === norm(ub.condition).slice(0, 18));
    if (!b) throw new Error(`UAH ${g.code} row ${ub.row}: no branch «${ub.condition}»`);
    used.add(b.id);
    if (spoken(ub.reply) && !b.placeholder && norm(b.reply) !== norm(ub.reply)) set(b, 'reply', ub.reply, `${b.id}: reply`);
    if (b.trigger === 'silence1' && spoken(ub.reply)) set(node, 'repetition1', ub.reply, `${id}: repetition1`);
    if (b.trigger === 'silence2' && spoken(ub.reply)) set(node, 'repetition2', ub.reply, `${id}: repetition2`);
    attachCriteria(b, ub.marks, `${g.code} row ${ub.row}`);
  }
}
for (const n of def.nodes) if (!mapped.has(n.id)) throw new Error(`Node ${n.id} is not in the UAH document`);

function attachCriteria(b, marks, where) {
  const key = (m) => `${m.variable}/${m.weight}`;
  const bag = (ms) => ms.map(key).sort().join(',');
  if (bag(marks) !== bag(b.marks)) throw new Error(`${where}: marks differ [${bag(marks)}] vs ${b.id} [${bag(b.marks)}]`);
  const pool = marks.map((m) => ({ ...m, taken: false }));
  for (const m of b.marks) {
    const u = pool.find((x) => !x.taken && key(x) === key(m));
    u.taken = true;
    if (u.score !== null && u.score !== -m.weight) throw new Error(`${where}: score ${u.score} for weight ${m.weight}`);
    if (u.criterion) set(m, 'criterion', u.criterion, `${b.id}: criterion of ${m.variable}`);
  }
}

/**
 * F0.2 in the UAH document asks whether the person sees the magnet and announces the final question about it. Its
 * marks depend on the gaze: 3 when the person does not look at it; 5 when they look but ask where it is or say they
 * cannot see it. The Word put 6 on «mira hacia la nevera pero no localiza el imán», so 6 goes with 5.
 */
function magnet(node, g) {
  const any = g.branches.find((b) => b.condition.startsWith('Responde cualquier cosa'));
  const [m3, m5] = any.marks;
  const b01 = node.branches.find((b) => b.id === 'F0.2.b01');
  const b02 = node.branches.find((b) => b.id === 'F0.2.b02');
  set(b01, 'description', 'No dirige la mirada hacia el imán', 'F0.2.b01: description');
  set(b01, 'marks', [{ variable: 3, weight: 1, text: 'Atención (no dirige la mirada hacia el imán)', condition: null, criterion: m3.criterion }], 'F0.2.b01: marks');
  set(b02, 'description', any.condition, 'F0.2.b02: description');
  set(b02, 'reply', any.reply, 'F0.2.b02: reply');
  set(b02, 'nextSource', any.next, 'F0.2.b02: nextSource');
  const b07 = {
    id: 'F0.2.b07',
    trigger: 'answer',
    evidence: 'either',
    match: null,
    description: 'Mira hacia el imán pero pregunta dónde está o dice que no lo ve',
    reply: any.reply,
    silent: false,
    placeholder: false,
    to: 'F0.3.dia',
    jump: false,
    rule: null,
    marks: [
      { variable: 5, weight: 1, text: 'Hemianopsia (mira hacia el imán pero no lo ve)', condition: 'Si dirige la mirada hacia el imán', criterion: m5.criterion },
      { variable: 6, weight: 1, text: 'Heminegligencia (mira hacia la nevera pero no localiza el imán)', condition: 'Si dirige la mirada hacia el imán' },
    ],
    observationsSource: m5.description ?? '',
    conditionSource: any.condition,
    nextSource: any.next,
    sourceRef: { document: annex.document, tableIndex0: 0, dataRowIndex1: m5.row },
  };
  const i = node.branches.findIndex((b) => b.id === 'F0.2.b07');
  if (i < 0) {
    node.branches.splice(node.branches.indexOf(b02) + 1, 0, b07);
    changes.push('F0.2: branch b07');
  } else if (JSON.stringify(node.branches[i]) !== JSON.stringify(b07)) {
    node.branches[i] = b07;
    changes.push('F0.2: branch b07');
  }
  // The answer row of the document carries the gaze marks; here they live on b01/b07, so the generic pass skips it.
  any.marks = [];
}

// ---------- Paths that depend on earlier results ----------
const n = (id) => nodes.get(id);
// «Deja cubiertos sin guardar»: wait; if the person does not go on, the step ends and 2.1 follows (no repetitions).
set(n('1.3').branches.find((b) => b.id === '1.3.b03'), 'afterSilence', { to: '2.1', jump: false }, '1.3.b03: afterSilence');
// «No los encuentra» is a memory failure only if the cutlery was put away in 1.3.
const lost = n('4.1').branches.find((b) => b.id === '4.1.b02').marks.find((m) => m.variable === 1);
set(lost, 'requires', { node: '1.3', outcome: 'completed' }, '4.1.b02: memory mark requires 1.3');
set(n('7.1'), 'title', 'Volver a sentarse', '7.1: title');
const dependencies = {
  '3.1.personas': [{ node: 'F0.4.explicacion', kind: 'recall', note: 'Número de comensales dicho al explicar la actividad', expected: 'cuatro' }],
  '3.2': [{ node: '3.1', kind: 'context', note: 'Si en 3.1 puso platos hondos en vez de llanos, se salta 3.2' }],
  '4.1': [{ node: '1.3', kind: 'context', note: 'Los cubiertos están donde los dejó en 1.3; «No los encuentra» solo puntúa Memoria si 1.3 se completó' }],
  '5.1': [{ node: 'F0.1.saludo', kind: 'context', note: 'Silla en la que estaba sentado al empezar la actividad' }],
  '5.2': [{ node: '5.1', kind: 'context', note: 'Se hace sentado, sin levantarse; si no encontró las servilletas en 5.1 se salta' }],
  '6.3': [{ node: 'F0.1.saludo', kind: 'recall', note: 'Nombre con el que se presentó el asistente', expected: def.assistantName }],
  '7.1': [{ node: 'F0.1.saludo', kind: 'context', note: 'Silla en la que estaba sentado al empezar la actividad' }],
  'F2.2': [
    { node: '1.3', kind: 'requires', note: 'Recuerda la colocación de las cucharas indicada en 1.3; si 1.3 no se presentó (por ejemplo, tras fallar 1.2), no se pregunta', expected: 'izquierda', onUnmet: 'skip' },
  ],
  'F3.1': [{ node: 'F0.2', kind: 'recall', note: 'Objeto que se pidió recordar al principio', expected: 'el imán' }],
};
for (const [id, deps] of Object.entries(dependencies)) set(n(id), 'dependsOn', deps, `${id}: dependsOn`);

// ---------- Protocol level ----------
const phases = annex.phases.map(({ id, code, name }) => ({ id, code, name }));
const steps = annex.steps.map(({ id, name }) => ({
  id,
  name,
  nodes: def.nodes.filter((x) => x.step === id).map((x) => x.id),
}));
set(def, 'phases', phases, 'phases');
set(def, 'steps', steps, 'steps');
set(def, 'rules', annex.legend.rules, 'rules');
set(def, 'exclusions', annex.legend.exclusions, 'exclusions');
set(def, 'scoringNotes', annex.legend.notes, 'scoringNotes');
for (const v of annex.variables) {
  const cur = def.variables.find((x) => x.id === v.id);
  if (!cur) throw new Error(`Variable ${v.id} missing`);
  for (const k of ['name', 'instrument', 'steps']) if (cur[k] !== v[k]) set(cur, k, v[k], `variable ${v.id}: ${k}`);
}
for (const r of annex.legend.routes) {
  const cur = def.routes.find((x) => x.id === r.id);
  if (!cur || cur.description !== r.description || cur.step !== r.step) throw new Error(`Route ${r.id} differs`);
}
set(def, 'sources', [{ file: annex.document, sha256: annex.sha256, author: annex.author, role: 'Protocolo revisado: textos, criterios de puntuación, fases, reglas y dependencias' }], 'sources');
if (changes.length) set(def, 'version', '1.1.0', 'version 1.1.0');

const after = JSON.stringify(def);
if (check) {
  if (after !== before) {
    console.error(`The definition is out of date with ${annex.document}:\n  ${changes.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`Up to date with ${annex.document}.`);
} else {
  if (after !== before) writeFileSync(defPath, `${JSON.stringify(def, null, 2)}\n`);
  console.log(changes.length ? `${changes.length} changes:\n  ${changes.join('\n  ')}` : 'No changes.');
}
