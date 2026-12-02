import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toneWav } from './audio';

export const fixtures = resolve('artifacts/voice-fixtures');
export const dist = (name: 'root' | 'prefix') => resolve(`artifacts/voice-dist/${name}`);
export const FAKE_MIC = resolve(fixtures, 'tone-440.wav');

/** Builds the SPA twice (root and /ocupacional/) and writes the fake microphone source. */
export default function globalSetup() {
  mkdirSync(fixtures, { recursive: true });
  writeFileSync(FAKE_MIC, toneWav(440, 2));
  const build = (name: 'root' | 'prefix', base: string) =>
    execFileSync('npx', ['vite', 'build', '--logLevel', 'warn'], {
      env: { ...process.env, PUBLIC_BASE_PATH: base, BUILD_OUT_DIR: dist(name) },
      stdio: 'inherit',
    });
  build('root', '/');
  build('prefix', '/ocupacional/');
}
