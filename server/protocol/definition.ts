import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  COMPLETED,
  STOP,
  WAIT_PARENT,
  definitionSchema,
  interactionOverlaySchema,
  type ProtocolDefinition,
  type ProtocolExecution,
  type ProtocolNode,
} from '../../shared/protocol';

const root = resolve(import.meta.dirname, '../..');
export type LoadedDefinition = {
  definition: ProtocolDefinition;
  hash: string;
  /** Structural hash over nodes, phases, lanes, branches and marks (ignores strictMode/wording tweaks). */
  structureHash: string;
  node(id: string): ProtocolNode;
  dual(parent: string): ProtocolDefinition['dualTasks'][number] | undefined;
  /** Effective strictMode for a given node (per-node override if present, otherwise protocol default). */
  strictMode(nodeId: string): boolean;
};

function computeStructureHash(def: ProtocolDefinition): string {
  const skeleton = {
    protocolId: def.protocolId,
    version: def.version,
    start: def.start,
    dualTasks: def.dualTasks,
    nodes: def.nodes.map((n) => ({
      id: n.id,
      phase: n.phase,
      lane: n.lane,
      type: n.type,
      parent: n.parent ?? null,
      next: n.next,
      branches: n.branches.map((b) => ({
        id: b.id,
        trigger: b.trigger,
        match: b.match ?? null,
        to: b.to,
        jump: b.jump,
        ...(b.afterSilence ? { afterSilence: b.afterSilence } : {}),
        marks: b.marks.map((m) => ({
          variable: m.variable,
          weight: m.weight,
          condition: m.condition ?? null,
          ...(m.requires ? { requires: m.requires } : {}),
        })),
      })),
      ...(n.dependsOn?.some((d) => d.onUnmet) ? { requires: n.dependsOn.filter((d) => d.onUnmet) } : {}),
    })),
  };
  return createHash('sha256').update(JSON.stringify(skeleton)).digest('hex');
}

/** True if `loaded` can safely interpret `ex` (exact hash, matching structureHash, or compatible legacy checkpoint). */
export function matchesDefinition(loaded: LoadedDefinition, ex: ProtocolExecution): boolean {
  if (loaded.hash === ex.definitionHash) return true;
  if (ex.definitionStructureHash) return loaded.structureHash === ex.definitionStructureHash;
  if (ex.definitionVersion !== loaded.definition.version) return false;
  const ids = new Set(loaded.definition.nodes.map((n) => n.id));
  const refs = [
    ex.mainTaskId,
    ...(ex.dialogueTaskId ? [ex.dialogueTaskId] : []),
    ...ex.visitedMainTasks.map((v) => v.taskId),
    ...ex.skipped.map((s) => s.nodeId),
    ...(ex.answers ?? []).map((a) => a.nodeId),
    ...ex.evidence.map((ev) => ev.nodeId),
    ...ex.pain.map((p) => p.nodeId),
    ...ex.exposures.map((x) => x.nodeId),
  ];
  return refs.every((id) => ids.has(id));
}

/** True when nothing from `from` to the end would be asked under communication support: only omitted or purely informative nodes remain. */
export function omittedTail(loaded: LoadedDefinition, from: string): boolean {
  let id = from;
  for (let guard = 0; id !== COMPLETED && guard < 100; guard++) {
    const n = loaded.node(id);
    if (!['omit', 'inform'].includes(n.communicationSupport?.mode ?? '')) return false;
    id = n.next;
  }
  return true;
}

/** Validates every reference up front: a broken graph must fail at load, never in the middle of a session. */
export function validateDefinition(def: ProtocolDefinition) {
  const nodes = new Map(def.nodes.map((n) => [n.id, n]));
  if (nodes.size !== def.nodes.length) throw new Error('Duplicate node id');
  const fail = (m: string) => {
    throw new Error(`Invalid protocol ${def.protocolId}: ${m}`);
  };
  if (!nodes.has(def.start)) fail('missing start node');
  const children = new Map<string, string>();
  for (const d of def.dualTasks) {
    const parent = nodes.get(d.parent);
    if (!parent || parent.type !== 'motor' || parent.lane !== 'main') fail(`dual parent ${d.parent}`);
    for (const c of d.children) {
      const n = nodes.get(c);
      if (!n || n.lane !== 'dialogue' || n.parent !== d.parent) fail(`dual child ${c}`);
      children.set(c, d.parent);
    }
  }
  for (const n of def.nodes) {
    if ((n.lane === 'dialogue') !== children.has(n.id)) fail(`lane of ${n.id}`);
    const valid = (t: string, allowStop: boolean) =>
      nodes.has(t) ||
      t === COMPLETED ||
      (allowStop && t === STOP) ||
      (n.lane === 'dialogue' && t === WAIT_PARENT);
    if (!valid(n.next, false)) fail(`next of ${n.id}`);
    for (const t of ['silence1', 'silence2', 'silence_final'] as const)
      if (n.branches.filter((b) => b.trigger === t).length !== 1) fail(`${n.id} lacks ${t}`);
    if (n.type === 'motor' && n.branches[0]?.trigger !== 'complete') fail(`${n.id} lacks completion`);
    const ids = new Set<string>();
    for (const b of n.branches) {
      if (ids.has(b.id)) fail(`duplicate branch ${b.id}`);
      ids.add(b.id);
      if (b.to !== null) {
        if (!valid(b.to, true)) fail(`target ${b.to} of ${b.id}`);
        const target = nodes.get(b.to);
        if (target && (target.lane === 'dialogue') !== (n.lane === 'dialogue')) fail(`lane jump in ${b.id}`);
        if (target && n.lane === 'dialogue' && target.parent !== n.parent) fail(`parent jump in ${b.id}`);
      }
      if (b.silent && b.reply) fail(`silent branch ${b.id} has a reply`);
      if (b.afterSilence) {
        if (b.trigger !== 'observation' || b.to !== null || n.type !== 'motor') fail(`afterSilence of ${b.id}`);
        if (!nodes.has(b.afterSilence.to) || nodes.get(b.afterSilence.to)!.lane !== 'main') fail(`afterSilence target of ${b.id}`);
      }
      for (const m of b.marks) if (m.requires && !nodes.has(m.requires.node)) fail(`requirement of a mark in ${b.id}`);
    }
    for (const d of n.dependsOn ?? []) {
      if (!nodes.has(d.node) || d.node === n.id) fail(`dependency ${d.node} of ${n.id}`);
      if (d.onUnmet && (d.kind !== 'requires' || n.lane !== 'main' || n.next === COMPLETED)) fail(`skip rule of ${n.id}`);
    }
  }
  for (const st of def.steps ?? []) for (const id of st.nodes) if (!nodes.has(id)) fail(`step ${st.id} names ${id}`);
  for (const ph of def.phases ?? []) if (!def.nodes.some((n) => n.phase === ph.id)) fail(`phase ${ph.code} has no step`);
  // Every node must be reachable from the start; dual children enter through their parent.
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id) || !nodes.has(id)) return;
    seen.add(id);
    const n = nodes.get(id)!;
    visit(n.next);
    for (const b of n.branches) if (b.to) visit(b.to);
    const dual = def.dualTasks.find((d) => d.parent === id);
    if (dual) visit(dual.children[0]!);
  };
  visit(def.start);
  const lost = def.nodes.filter((n) => !seen.has(n.id)).map((n) => n.id);
  if (lost.length) fail(`unreachable nodes: ${lost.join(', ')}`);
}

/** Merges the interaction overlay (completion policies and supported variants) into the nodes. */
function applyOverlay(def: ProtocolDefinition, overlayRaw: string) {
  const overlay = interactionOverlaySchema.parse(JSON.parse(overlayRaw));
  if (overlay.protocolId !== def.protocolId) throw new Error(`Invalid interaction overlay for ${def.protocolId}`);
  const nodes = new Map(def.nodes.map((n) => [n.id, n]));
  for (const [id, o] of Object.entries(overlay.nodes)) {
    const n = nodes.get(id);
    if (!n) throw new Error(`Invalid interaction overlay: unknown node ${id}`);
    if (o.completion) {
      if (n.type !== 'motor') throw new Error(`Invalid interaction overlay: ${id} is not a physical task`);
      n.completionPolicy = o.completion;
    }
    if (o.support) {
      if ((o.support.mode === 'motor') !== (n.type === 'motor')) throw new Error(`Invalid interaction overlay: mode of ${id}`);
      if (o.support.mode !== 'omit' && !o.support.utterance) throw new Error(`Invalid interaction overlay: ${id} lacks a variant`);
      for (const b of Object.keys(o.support.replies ?? {}))
        if (!n.branches.some((x) => x.id === b)) throw new Error(`Invalid interaction overlay: branch ${b}`);
      n.communicationSupport = { mode: o.support.mode, utterance: o.support.utterance ?? null, replies: o.support.replies ?? {} };
    }
  }
  // Every node a patient could be asked something at needs an explicit adaptation: nothing is cut by regex.
  for (const n of def.nodes)
    if (n.lane === 'main' && !n.communicationSupport) throw new Error(`Invalid interaction overlay: ${n.id} has no adaptation`);
}

export function parseDefinition(raw: string, overlayRaw?: string): LoadedDefinition {
  const definition = definitionSchema.parse(JSON.parse(raw));
  validateDefinition(definition);
  if (overlayRaw !== undefined) applyOverlay(definition, overlayRaw);
  const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
  return {
    definition,
    hash: createHash('sha256')
      .update(overlayRaw === undefined ? raw : `${raw}\n${overlayRaw}`)
      .digest('hex'),
    structureHash: computeStructureHash(definition),
    node: (id) => {
      const n = nodes.get(id);
      if (!n) throw new Error(`Unknown node ${id}`);
      return n;
    },
    dual: (parent) => definition.dualTasks.find((d) => d.parent === parent),
    strictMode: (nodeId) => nodes.get(nodeId)?.strictMode ?? definition.strictMode,
  };
}

const cache = new Map<string, LoadedDefinition>();
/**
 * `id` loads the current definition; `id@x.y.z` loads an archived version from
 * config/protocols/versions/, byte-for-byte as it was published, so a clinician can
 * still run it and sessions recorded with it still verify.
 */
export function loadDefinition(ref: string): LoadedDefinition {
  const m = /^([a-z0-9-]+)(?:@(\d+\.\d+\.\d+))?$/.exec(ref);
  if (!m) throw new Error('Invalid protocol id');
  const cached = cache.get(ref);
  if (cached) return cached;
  const [, protocolId, version] = m;
  const base = version
    ? resolve(root, `config/protocols/versions/${protocolId}.${version}`)
    : resolve(root, `config/protocols/${protocolId}`);
  const overlayPath = version ? `${base}.interaction.json` : `${base}.interaction.v1.json`;
  const loaded = parseDefinition(
    readFileSync(version ? `${base}.json` : `${base}.v1.json`, 'utf8'),
    existsSync(overlayPath) ? readFileSync(overlayPath, 'utf8') : undefined,
  );
  if (loaded.definition.protocolId !== protocolId || (version && loaded.definition.version !== version))
    throw new Error(`Definition file does not match ${ref}`);
  cache.set(ref, loaded);
  return loaded;
}
/** The definition a recorded execution was run with: the current one, or the archived version it names. */
export function loadDefinitionFor(ex: Pick<ProtocolExecution, 'protocolId' | 'definitionVersion'>): LoadedDefinition {
  const current = loadDefinition(ex.protocolId);
  if (!ex.definitionVersion || current.definition.version === ex.definitionVersion) return current;
  try {
    return loadDefinition(`${ex.protocolId}@${ex.definitionVersion}`);
  } catch {
    return current;
  }
}
