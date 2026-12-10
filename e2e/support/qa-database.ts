import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** SQLite file of the QA server (scripts/e2e-server.ts), known to the tests so a fixture can be written into it. */
export const QA_DATABASE_DIR = join(tmpdir(), 'neur-eye-to-e2e');
export const QA_DATABASE = join(QA_DATABASE_DIR, 'qa.sqlite');
