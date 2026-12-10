import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const directory = mkdtempSync(join(tmpdir(), 'neur-eye-tos-e2e-'));
process.env.PORT = '4311';
process.env.DATABASE_PATH = join(directory, 'qa.sqlite');
process.env.COOKIE_SECURE = 'false';
// Hermetic: a developer's .env (pipecat mode, a real broker) must not leak into the QA server.
// Variables already set take precedence over the ones server/index.ts loads from .env.
process.env.CONVERSATION_MODE = 'mock';
process.env.MQTT_ENABLED = 'false';
process.on('exit', () => {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    /* OS releases SQLite handles on exit. Only fictional QA data. */
  }
});
await import('../server/index');
