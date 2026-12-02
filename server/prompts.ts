import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { Patient, Scale } from '../shared/domain';

export const promptVersion = '1.1.0';
const root = resolve(import.meta.dirname, '..');
const schema = z
  .object({
    id: z.string(),
    version: z.string(),
    title: z.string(),
    description: z.string(),
    mode: z.enum(['simulation', 'clinical', 'protocol']),
    enabled: z.boolean(),
    protocol: z.string().nullable(),
  })
  .strict();
export function loadScales(): Scale[] {
  return readdirSync(resolve(root, 'config/scales'))
    .filter((f) => f.endsWith('.json'))
    .map((file) =>
      schema.parse(JSON.parse(readFileSync(resolve(root, 'config/scales', file), 'utf8'))),
    );
}
export function composePrompt(patient: Patient, scale: Scale, sessionId: string) {
  const modules = ['base', 'protocol', 'adaptations', 'context', 'session'].map((name) => ({
    name,
    content: readFileSync(resolve(root, `prompts/v1/${name}.md`), 'utf8'),
  }));
  return {
    version: promptVersion,
    instructions: modules,
    protocol: { id: scale.id, version: scale.version, content: scale.protocol, mode: scale.mode },
    // No free text, identifiers, diagnosis, age or previous transcripts cross this boundary.
    authorizedContext: {
      difficulties: [...patient.difficulties],
      adaptations: [...patient.adaptations],
    },
    session: { id: sessionId, status: 'active' as const },
  };
}
export type PromptBundle = ReturnType<typeof composePrompt>;
