import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

// Fake microphone: Chromium feeds a synthetic WAV tone as getUserMedia audio and auto-grants permission.
export default defineConfig({
  testDir: './e2e/voice',
  globalSetup: './e2e/support/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120000,
  expect: { timeout: 15000 },
  outputDir: './artifacts/playwright-voice',
  reporter: [['list']],
  use: {
    viewport: { width: 1440, height: 1000 },
    locale: 'es-ES',
    timezoneId: 'Europe/Madrid',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: {
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-audio-capture=${resolve('artifacts/voice-fixtures/tone-440.wav')}`,
      ],
    },
  },
});
