import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { Store } from '../server/database';
if (existsSync('.env')) loadEnvFile('.env');
const store = new Store(process.env.DATABASE_PATH ?? './data/neur-eye-to.sqlite');
console.log(store.purge(process.argv.includes('--apply')));
store.close();
