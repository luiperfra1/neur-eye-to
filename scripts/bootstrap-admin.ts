import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { Store } from '../server/database';
import { Auth, credentials } from '../server/auth';
// Local administrative initialisation: the public /api/auth/bootstrap route is off in production.
// Usage: NEUR_EYE_ADMIN_PASSWORD=... tsx scripts/bootstrap-admin.ts <usuario> "<nombre>"
const envFile = existsSync('.env') ? '.env' : resolve(import.meta.dirname, '../.env');
if (existsSync(envFile)) loadEnvFile(envFile);
const [username, name] = process.argv.slice(2);
const store = new Store(process.env.DATABASE_PATH ?? './data/neur-eye-to.sqlite');
try {
  new Auth(store, false).bootstrap(
    credentials.parse({ username, name, password: process.env.NEUR_EYE_ADMIN_PASSWORD }),
  );
  console.log('Cuenta inicial creada.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'No se pudo crear la cuenta.');
  process.exitCode = 1;
} finally {
  store.close();
}
