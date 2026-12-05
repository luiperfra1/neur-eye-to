import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { Store } from '../server/database';
const envFile = existsSync('.env') ? '.env' : resolve(import.meta.dirname, '../.env');
if (existsSync(envFile)) loadEnvFile(envFile);
const store = new Store(process.env.DATABASE_PATH ?? './data/neur-eye-to.sqlite');
console.log(store.purge(process.argv.includes('--apply')));
store.close();
