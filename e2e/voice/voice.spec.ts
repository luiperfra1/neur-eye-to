import { test, expect, type Page } from '@playwright/test';
import {
  expectNoResidue,
  installProbe,
  login,
  openSession,
  releaseGum,
  setGum,
  startStack,
  summary,
  type Stack,
} from '../support/harness';
import { tonePower } from '../support/audio';

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack();
});
test.afterAll(async () => {
  await stack.stop();
});

const activate = (page: Page) => page.getByRole('button', { name: 'Activar voz' });
const idle = (page: Page) => page.getByText('Voz preparada · micrófono apagado');
const live = (page: Page) =>
  page.getByTestId('voice-status').filter({ hasText: 'Micrófono activo' });

async function prepare(page: Page) {
  await installProbe(page);
  await login(page, stack);
  return openSession(page, stack);
}

test('activation, reception, playback, final over SSE, barge-in, pause, resume and logout', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
  const id = await prepare(page);
  const { service } = stack;

  // Nothing touches the microphone before the click.
  await expect(idle(page)).toBeVisible();
  await page.waitForTimeout(500);
  expect(await summary(page)).toMatchObject({ gumCalls: 0, liveTracks: 0, openSockets: 0 });

  await activate(page).click();
  await expect(live(page)).toBeVisible();
  let state = await summary(page);
  expect(state).toMatchObject({ gumCalls: 1, liveTracks: 1, openSockets: 1 });
  expect(state.constraints?.audio).toMatchObject({
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
  });
  expect(service.hasAudioSocket(id)).toBe(true);

  // The fake source is a 440 Hz tone: it arrives as 640-byte PCM16 frames at 16 kHz.
  await expect.poll(() => service.receivedBytes(), { timeout: 20000 }).toBeGreaterThan(48000);
  expect(new Set(service.frames)).toEqual(new Set([640]));
  const samples = service.receivedSamples().subarray(8000);
  expect(tonePower(samples, 16000, 440)).toBeGreaterThan(0.3);
  expect(tonePower(samples, 16000, 1500)).toBeLessThan(0.02);

  service.transcript(id, 'turn-1', 'Texto ficticio del paciente');
  await expect(page.getByText('Texto ficticio del paciente', { exact: true })).toBeVisible();

  // Streaming delta is ephemeral; the canonical final text arrives once over SSE.
  const first = service.speak(id, {
    turnId: 'turn-1',
    utteranceId: 'u1',
    seconds: 2,
    chunkMs: 100,
    paceMs: 50,
    deltas: ['Hola, ', 'soy el asistente'],
    final: 'Hola, soy el asistente ficticio.',
  });
  // The streamed text lives in the chat message of the turn, not in an overlay.
  await expect(page.getByText('Hola, soy el asistente', { exact: true })).toBeVisible();
  await expect(page.getByTestId('voice-playback')).toHaveText('Reproduciendo respuesta');
  await expect(live(page)).toBeVisible();
  await first;
  await expect(page.getByText('Hola, soy el asistente ficticio.', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Hola, soy el asistente', { exact: true })).toHaveCount(0);
  // playback.end is not the end of the sound: drained only follows the last audible node.
  expect(service.drained).toEqual([]);
  await expect
    .poll(() => service.drained.map((d) => d.utteranceId), { timeout: 8000 })
    .toEqual(['u1']);
  expect(service.drained[0]!.generation).toBeGreaterThan(0);
  await expect(page.getByTestId('voice-playback')).toHaveText('Sin reproducción en curso');

  // Barge-in clears scheduled audio without drained and keeps listening.
  const before = (await summary(page)).started;
  service.transcript(id, 'turn-2', 'Otra frase ficticia');
  void service.speak(id, { turnId: 'turn-2', utteranceId: 'u2', seconds: 8, paceMs: 40 });
  await expect.poll(async () => (await summary(page)).started - before).toBeGreaterThan(3);
  service.clear(id, 'u2');
  await expect.poll(async () => (await summary(page)).stopped).toBeGreaterThan(0);
  await expect(page.getByTestId('voice-playback')).toHaveText('Sin reproducción en curso');
  await page.waitForTimeout(1500);
  expect(service.drained.map((d) => d.utteranceId)).toEqual(['u1']);
  await expect(live(page)).toBeVisible();
  void service.speak(id, {
    turnId: 'turn-2',
    utteranceId: 'u3',
    seconds: 1,
    final: 'Segunda respuesta.',
  });
  await expect(page.getByText('Segunda respuesta.', { exact: true })).toHaveCount(1);
  await expect.poll(() => service.drained.map((d) => d.utteranceId)).toEqual(['u1', 'u3']);
  // Two turns stay as two separate assistant messages.
  await expect(page.locator('.message.assistant')).toHaveCount(2);

  // Pause: local cleanup first, no reopening, explicit reactivation afterwards.
  await page.getByRole('button', { name: 'Pausar', exact: true }).click();
  await expectNoResidue(page);
  await expect(page.getByRole('heading', { name: 'En pausa', exact: true })).toBeVisible();
  expect(service.controls.map((c) => c.action)).toContain('pause');
  await page.getByRole('button', { name: 'Reanudar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  await expect(idle(page)).toBeVisible();
  state = await summary(page);
  expect(state).toMatchObject({ gumCalls: 1, liveTracks: 0, openSockets: 0 });

  await activate(page).click();
  await expect(live(page)).toBeVisible();
  expect((await summary(page)).gumCalls).toBe(2);
  // Stopping only the voice leaves the evaluation running.
  await page.getByRole('button', { name: 'Detener voz' }).click();
  await expectNoResidue(page);
  await expect(idle(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  await expect.poll(() => service.hasAudioSocket(id)).toBe(false);
  expect(service.controls.filter((c) => c.action === 'pause')).toHaveLength(1);

  await activate(page).click();
  await expect(live(page)).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expectNoResidue(page);
  await expect(page.getByRole('heading', { name: 'Te damos la bienvenida' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('denied permission keeps typed input, asks once and leaves nothing open', async ({ page }) => {
  await prepare(page);
  await setGum(page, 'deny');
  await activate(page).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'denegado el permiso del micrófono' }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('entrada escrita');
  await page.waitForTimeout(1000);
  expect(await summary(page)).toMatchObject({
    gumCalls: 1,
    liveTracks: 0,
    openContexts: 0,
    openSockets: 0,
  });
  await page.getByLabel('Mensaje del paciente').fill('Mensaje escrito ficticio');
  await page.getByRole('button', { name: 'Enviar mensaje' }).click();
  await expect(page.getByText('Mensaje escrito ficticio', { exact: true })).toBeVisible();
  await expect
    .poll(() => stack.service.turns.map((t) => t.text))
    .toContain('Mensaje escrito ficticio');
});

test('stop before permission, double click and unmount leave no tracks, contexts or sockets', async ({
  page,
}) => {
  const id = await prepare(page);
  const { service } = stack;
  await setGum(page, 'hold');
  await activate(page).click();
  await expect(page.getByText('Activando voz')).toBeVisible();
  await page.getByRole('button', { name: 'Cancelar activación' }).click();
  await expect(idle(page)).toBeVisible();
  await releaseGum(page);
  await expectNoResidue(page);
  expect(await summary(page)).toMatchObject({ gumCalls: 1 });
  expect(service.hasAudioSocket(id)).toBe(false);

  await setGum(page, 'real');
  // Two synchronous clicks on the same button before React re-renders.
  await activate(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(live(page)).toBeVisible();
  expect(await summary(page)).toMatchObject({ gumCalls: 2, liveTracks: 1, openSockets: 1 });

  // Leaving the screen unmounts the component: everything closes, the evaluation keeps running.
  await page.evaluate(() => {
    window.location.hash = '#/';
  });
  await expectNoResidue(page);
  // The fake service is shared across tests: only this evaluation's controls count.
  expect(service.controls.filter((c) => c.id === id).map((c) => c.action)).not.toContain('pause');
});

test('device removal, suspended audio and service loss show specific messages', async ({
  page,
}) => {
  const id = await prepare(page);
  await activate(page).click();
  await expect(live(page)).toBeVisible();

  await page.evaluate(() => {
    const probe = (window as unknown as { __probe: { contexts: AudioContext[] } }).__probe;
    void probe.contexts[0]!.suspend();
  });
  await expect(page.getByRole('button', { name: 'Reactivar audio' })).toBeVisible();
  await page.getByRole('button', { name: 'Reactivar audio' }).click();
  await expect(page.getByRole('button', { name: 'Reactivar audio' })).toHaveCount(0);

  await page.evaluate(() => {
    const probe = (window as unknown as { __probe: { tracks: MediaStreamTrack[] } }).__probe;
    probe.tracks[0]!.dispatchEvent(new Event('ended'));
  });
  await expect(page.getByRole('alert')).toContainText('micrófono se ha desconectado');
  await expectNoResidue(page);
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();

  await activate(page).click();
  await expect(live(page)).toBeVisible();
  await expect.poll(() => stack.service.hasAudioSocket(id)).toBe(true);
  stack.service.dropSocket(id);
  await expect(page.getByRole('alert')).toContainText('conexión con el servicio de voz');
  await expectNoResidue(page);
});

test('layout, targets and keyboard at 390, 768 and 1440 px', async ({ page }) => {
  await prepare(page);
  for (const [width, height] of [
    [390, 844],
    [768, 1024],
    [1440, 1000],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(activate(page)).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    const box = (await activate(page).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `artifacts/screenshots/voice-${width}.png`, fullPage: true });
  }
  await activate(page).focus();
  await page.keyboard.press('Enter');
  await expect(live(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Detener voz' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(idle(page)).toBeVisible();
  await expect(activate(page)).toBeFocused();
  await expectNoResidue(page);
});
