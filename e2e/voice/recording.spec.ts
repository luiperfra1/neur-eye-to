import { test, expect } from '@playwright/test';
import { expectNoResidue, installProbe, login, openSession, startStack, type Stack } from '../support/harness';

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack();
});
test.afterAll(async () => {
  await stack.stop();
});

type Part = { id: string; part: number; mime: string; durationMs: number | null; bytes: number; finished: boolean; timeline?: Array<{ startMs: number; endMs: number; label: string }> };

test('recording: both voices on their own channel, uploaded while the session runs and playable with a known length', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
  await installProbe(page);
  await login(page, stack);
  const id = await openSession(page, stack, { recordAudio: true });
  const api = (path: string) => `${stack.origin}${stack.prefix}/api${path}`;

  await page.getByRole('button', { name: 'Activar voz' }).click();
  await expect(page.getByTestId('voice-status').filter({ hasText: 'Micrófono activo' })).toBeVisible();
  await expect(page.getByTestId('voice-recording')).toHaveText(/Grabando audio/);

  // The fake microphone is a 440 Hz tone; the assistant speaks a 330 Hz tone for three seconds.
  await page.waitForTimeout(1500);
  void stack.service.speak(id, { turnId: 't1', utteranceId: 'r1', seconds: 3, final: 'Respuesta ficticia.' });
  await expect.poll(() => stack.service.drained.map((d) => d.utteranceId), { timeout: 15000 }).toContain('r1');
  // The voice service has learned the patient's voice and heard another one 0.5–1.5 s into this connection's audio.
  const connectionId = stack.service.connectionIds.get(id)!;
  stack.service.send(id, { type: 'voice.profile', state: 'learned', speechMs: 10000, targetMs: 10000, mixed: false, relearned: 0 });
  stack.service.send(id, { type: 'patient.voice_segment', connectionId, segment: 0, startMs: 500, endMs: 1500, label: 'other', score: 0.1, mixed: false, spans: [] });
  await expect(page.getByTestId('voice-profile-state')).toHaveText('aprendida');
  // Pieces are uploaded while the session runs, not only at the end.
  await expect
    .poll(async () => ((await (await page.request.get(api(`/evaluations/${id}/recordings`))).json()) as Part[]).length, { timeout: 10000 })
    .toBe(1);
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: 'Detener voz' }).click();
  await expectNoResidue(page);

  let part: Part | undefined;
  await expect
    .poll(async () => {
      [part] = (await (await page.request.get(api(`/evaluations/${id}/recordings`))).json()) as Part[];
      return part?.finished;
    })
    .toBe(true);
  expect(part!.mime).toBe('audio/webm');
  expect(part!.durationMs).toBeGreaterThan(4000);
  // The browser told where the audio it sent begins in the recording: the segment lands about where it was heard.
  expect(part!.timeline).toHaveLength(1);
  expect(part!.timeline![0]!.label).toBe('other');
  expect(Math.abs(part!.timeline![0]!.startMs - 500)).toBeLessThan(500);
  expect(part!.timeline![0]!.endMs - part!.timeline![0]!.startMs).toBe(1000);

  // Decoded in the browser: patient on the left, assistant on the right.
  const audio = await page.evaluate(async (url) => {
    const bytes = await (await fetch(url)).arrayBuffer();
    const decoded = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes);
    const power = (x: Float32Array, hz: number) => {
      const coeff = 2 * Math.cos((2 * Math.PI * hz) / decoded.sampleRate);
      let s1 = 0;
      let s2 = 0;
      let energy = 0;
      for (const v of x) {
        const s = v + coeff * s1 - s2;
        s2 = s1;
        s1 = s;
        energy += v * v;
      }
      return energy ? (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (energy * x.length) : 0;
    };
    const left = decoded.getChannelData(0);
    const right = decoded.getChannelData(1);
    const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
    return {
      channels: decoded.numberOfChannels,
      seconds: decoded.duration,
      left440: power(left, 440),
      left330: power(left, 330),
      right330: power(right, 330),
      rightLevel: rms(right),
    };
  }, api(`/evaluations/${id}/recordings/${part!.id}/audio`));
  expect(audio.channels).toBe(2);
  expect(Math.abs(audio.seconds * 1000 - part!.durationMs!)).toBeLessThan(1500);
  // Each tone stays on its side: the microphone's on the left, the assistant's on the right.
  expect(audio.left440).toBeGreaterThan(0.15);
  expect(audio.left330).toBeLessThan(audio.left440 / 20);
  expect(audio.rightLevel).toBeGreaterThan(0.01);
  expect(audio.right330).toBeGreaterThan(0.1);

  // Closed, the evaluation shows the part with a player whose length is known (the header carries it).
  await page.request.post(api(`/evaluations/${id}/control`), { headers: { 'X-Neur-Eye': '1' }, data: { action: 'complete' } });
  await page.goto(`${stack.home}#/evaluations/${id}`);
  await page.getByRole('tab', { name: /^Conversación/ }).click();
  await expect(page.getByRole('heading', { name: 'Grabación de la sesión' })).toBeVisible();
  await expect(page.getByText('Parte 1', { exact: false })).toBeVisible();
  await expect(page.getByTestId('voice-timeline')).toBeVisible();
  await expect(page.getByTestId('recording-view-paciente')).toBeEnabled();
  await expect(page.getByTestId('recording-download-resto')).toBeVisible();
  const player = page.locator('.recording-part audio');
  await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.duration)).toBeGreaterThan(4);
  expect(await player.evaluate((el: HTMLAudioElement) => Number.isFinite(el.duration))).toBe(true);
  expect(errors).toEqual([]);
});

test('recording: without consent nothing is recorded and the evaluation says so', async ({ page }) => {
  await installProbe(page);
  await login(page, stack);
  const id = await openSession(page, stack, { recordAudio: false });
  await page.getByRole('button', { name: 'Activar voz' }).click();
  await expect(page.getByTestId('voice-status').filter({ hasText: 'Micrófono activo' })).toBeVisible();
  await expect(page.getByTestId('voice-recording')).toHaveCount(0);
  await page.waitForTimeout(5000);
  await page.getByRole('button', { name: 'Detener voz' }).click();
  await expectNoResidue(page);
  const api = (path: string) => `${stack.origin}${stack.prefix}/api${path}`;
  expect(await (await page.request.get(api(`/evaluations/${id}/recordings`))).json()).toEqual([]);
  await page.request.post(api(`/evaluations/${id}/control`), { headers: { 'X-Neur-Eye': '1' }, data: { action: 'complete' } });
  await page.goto(`${stack.home}#/evaluations/${id}`);
  await page.getByRole('tab', { name: /^Conversación/ }).click();
  await expect(page.getByText('No se grabó el audio', { exact: false })).toBeVisible();
});

test('recording: a long session keeps uploading past the 64 KB the browser allows for keepalive requests', async ({ page }) => {
  test.setTimeout(60_000);
  await installProbe(page);
  await login(page, stack);
  const id = await openSession(page, stack, { recordAudio: true });
  const api = (path: string) => `${stack.origin}${stack.prefix}/api${path}`;
  const bytes = async () => (((await (await page.request.get(api(`/evaluations/${id}/recordings`))).json()) as Part[])[0]?.bytes ?? 0);
  await page.getByRole('button', { name: 'Activar voz' }).click();
  await expect(page.getByTestId('voice-recording')).toHaveText(/Grabando audio/);
  // Pieces of real size: every keepalive request held its body until read, and the third one never left the browser.
  await expect.poll(bytes, { timeout: 40_000, intervals: [1000] }).toBeGreaterThan(96 * 1024);
  await expect(page.getByText('No se pudo guardar la grabación', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Detener voz' }).click();
  await expectNoResidue(page);
});
