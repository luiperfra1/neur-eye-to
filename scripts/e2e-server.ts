import { mkdirSync, rmSync } from 'node:fs';
import { QA_DATABASE, QA_DATABASE_DIR } from '../e2e/support/qa-database';
// A fixed path, so the clinical report test can write its fixture into this database; a fresh one each run.
const directory = QA_DATABASE_DIR;
rmSync(directory, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });
process.env.PORT = '4311';
process.env.DATABASE_PATH = QA_DATABASE;
process.env.COOKIE_SECURE = 'false';
// Hermetic: a developer's .env (pipecat mode, a real broker) must not leak into the QA server.
// Variables already set take precedence over the ones server/index.ts loads from .env.
process.env.CONVERSATION_MODE = 'mock';
process.env.MQTT_ENABLED = 'false';
process.env.RECORDINGS_DIR = `${directory}/recordings`;
process.on('exit', () => {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    /* OS releases SQLite handles on exit. Only fictional QA data. */
  }
});
await import('../server/index');
