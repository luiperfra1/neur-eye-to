import { z } from 'zod';

/** Ollama model names: «qwen3.5:9b», «llama3.2», «hf.co/org/model:tag». Same rule as the voice service. */
export const OLLAMA_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,120}(:[A-Za-z0-9._-]{1,60})?$/;

export const llmSelection = z
  .object({ provider: z.enum(['gemini', 'ollama']), ollamaModel: z.string().regex(OLLAMA_MODEL, 'Nombre de modelo no válido.') })
  .strict();
export type LlmSelection = z.infer<typeof llmSelection>;

/** What the voice service reports about its conversation model and any switch in progress. */
export const llmStatus = z.object({
  active: z.object({ provider: z.string(), model: z.string() }),
  localModel: z.string(),
  localInstalled: z.boolean().nullable(),
  installed: z.array(z.string()).nullable(),
  ollamaReachable: z.boolean(),
  gemini: z.object({ available: z.boolean(), model: z.string() }),
  geminiPausedSecs: z.number(),
  preference: z.object({ provider: z.string(), ollamaModel: z.string() }).nullable(),
  job: z.object({
    state: z.enum(['idle', 'checking', 'pulling', 'switching', 'error']),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    status: z.string(),
    percent: z.number().nullable(),
    error: z.string().nullable(),
    warning: z.string().nullable().optional(),
  }),
});
export type LlmStatus = z.infer<typeof llmStatus>;
