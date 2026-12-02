import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  COMPLETED,
  STOP,
  WAIT_PARENT,
  definitionSchema,
  type ProtocolDefinition,
  type ProtocolNode,
} from '../../shared/protocol';

const root = resolve(import.meta.dirname, '../..');
export type LoadedDefinition = {
  definition: ProtocolDefinition;
  hash: string;
  node(id: string): ProtocolNode;
  dual(parent: string): ProtocolDefinition['dualTasks'][number] | undefined;
};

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
    }
  }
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

export function parseDefinition(raw: string): LoadedDefinition {
  const definition = definitionSchema.parse(JSON.parse(raw));
  validateDefinition(definition);
  const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
  return {
    definition,
    hash: createHash('sha256').update(raw).digest('hex'),
    node: (id) => {
      const n = nodes.get(id);
      if (!n) throw new Error(`Unknown node ${id}`);
      return n;
    },
    dual: (parent) => definition.dualTasks.find((d) => d.parent === parent),
  };
}

const cache = new Map<string, LoadedDefinition>();
export function loadDefinition(protocolId: string): LoadedDefinition {
  if (!/^[a-z0-9-]+$/.test(protocolId)) throw new Error('Invalid protocol id');
  const cached = cache.get(protocolId);
  if (cached) return cached;
  const loaded = parseDefinition(
    readFileSync(resolve(root, `config/protocols/${protocolId}.v1.json`), 'utf8'),
  );
  cache.set(protocolId, loaded);
  return loaded;
}
