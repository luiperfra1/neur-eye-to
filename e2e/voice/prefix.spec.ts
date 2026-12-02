import { test, expect } from '@playwright/test';
import {
  expectNoResidue,
  installProbe,
  login,
  openSession,
  startStack,
  summary,
  type Stack,
} from '../support/harness';

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack({ prefix: '/ocupacional' });
});
test.afterAll(async () => {
  await stack.stop();
});

test('everything works under /ocupacional/ and nothing reaches the root site', async ({
  page,
  context,
}) => {
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  page.on('websocket', (socket) => urls.push(socket.url()));
  await installProbe(page);
  await login(page, stack);
  const id = await openSession(page, stack);
  const { service, proxy } = stack;

  await page.getByRole('button', { name: 'Activar voz' }).click();
  await expect(page.getByTestId('voice-status')).toHaveText('Micrófono activo');
  await expect.poll(() => service.receivedBytes(), { timeout: 20000 }).toBeGreaterThan(16000);
  service.transcript(id, 't1', 'Texto ficticio');
  void service.speak(id, {
    turnId: 't1',
    utteranceId: 'u1',
    seconds: 1,
    final: 'Respuesta bajo prefijo.',
  });
  await expect(page.getByText('Respuesta bajo prefijo.', { exact: true })).toBeVisible();
  await expect.poll(() => service.drained.length).toBe(1);

  const socketUrls = (await summary(page)).socketUrls;
  expect(socketUrls).toEqual([
    `ws://127.0.0.1:${proxy!.port}/ocupacional/api/evaluations/${id}/audio`,
  ]);
  const own = urls.filter(
    (u) => u.startsWith(stack.origin) || u.startsWith(`ws://127.0.0.1:${proxy!.port}`),
  );
  expect(own.length).toBeGreaterThan(5);
  for (const url of own) expect(new URL(url).pathname).toMatch(/^\/ocupacional\//);
  expect(proxy!.forwarded).toEqual(
    expect.arrayContaining([
      `/api/evaluations/${id}/events`,
      `UPGRADE /api/evaluations/${id}/audio`,
      `/api/evaluations/${id}/media`,
    ]),
  );
  expect(proxy!.forwarded.some((p) => p.startsWith('/assets/pcm-capture.worklet-'))).toBe(true);
  // The sentinel root site must never see a TOS call.
  expect(proxy!.rootHits).toEqual([]);

  // Cookie: TOS-specific name, scoped to the prefix, never sent to the root.
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === 'neur_eye_tos_session');
  expect(session).toMatchObject({ path: '/ocupacional', httpOnly: true, sameSite: 'Strict' });
  expect(cookies.some((c) => c.name === 'neur_eye_session')).toBe(false);
  expect(await context.cookies(`${stack.origin}/`)).toEqual([]);

  // A network drop shows the 1006 message, closes everything and the server pauses the session.
  proxy!.dropUpgrades();
  await expect(page.getByRole('alert')).toContainText('1006');
  await expectNoResidue(page);
  await expect(page.getByRole('heading', { name: 'En pausa', exact: true })).toBeVisible();

  // Public bootstrap is off behind a public origin, even over loopback.
  const bootstrap = await fetch(`http://127.0.0.1:${stack.appPort}/api/auth/bootstrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
    body: '{}',
  });
  expect(bootstrap.status).toBe(404);

  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Te damos la bienvenida' })).toBeVisible();
  expect((await context.cookies()).some((c) => c.name === 'neur_eye_tos_session')).toBe(false);
  expect(proxy!.rootHits).toEqual([]);
});
