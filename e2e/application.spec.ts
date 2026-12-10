import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

test('complete supervised workflow and desktop, tablet and mobile interfaces', async ({ page }) => {
  mkdirSync('artifacts/screenshots', { recursive: true });
  const errors: string[] = [];
  async function capture(path: string) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  }
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Prepara tu espacio' })).toBeVisible();
  await page.getByLabel('Nombre de la terapeuta').fill('Ana · QA');
  await page.getByLabel('Usuario', { exact: true }).fill('qa-terapeuta');
  await page.getByLabel('Contraseña', { exact: true }).fill('Ficticia-Solo-QA-2026!');
  await page.getByRole('button', { name: 'Crear cuenta local' }).click();
  await expect(page.getByRole('heading', { name: 'Hola, Ana.' })).toBeVisible();
  await page.getByRole('button', { name: 'Cargar pacientes ficticios' }).click();
  await expect(page.getByText('Marta · demo', { exact: true })).toBeVisible();
  await capture('artifacts/screenshots/01-dashboard-desktop.png');
  if (await page.getByRole('button', { name: 'Abrir navegación' }).isVisible())
    await page.getByRole('button', { name: 'Abrir navegación' }).click();
  await page.getByRole('navigation').getByRole('button', { name: 'Pacientes' }).click();
  await expect(page.getByRole('heading', { name: 'Pacientes', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Nuevo paciente' }).click();
  await page.getByLabel('Código seudónimo *').fill('QA-005');
  await page.getByLabel('Alias del paciente *').fill('Paciente de prueba');
  await page.getByLabel('Contexto relevante').fill('Caso ficticio de comprobación.');
  await page.getByLabel('Comunicación', { exact: true }).check();
  await page.getByLabel('Tiempo de respuesta ampliado', { exact: true }).check();
  await page
    .getByLabel('Observaciones de la terapeuta', { exact: true })
    .fill('Observación ficticia para la demostración.');
  await page.getByRole('button', { name: 'Crear paciente', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Paciente de prueba', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Editar ficha' }).click();
  await page.getByLabel('Alias del paciente *').fill('Paciente QA actualizado');
  await page.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(
    page.getByRole('heading', { name: 'Paciente QA actualizado', exact: true }),
  ).toBeVisible();
  await capture('artifacts/screenshots/02-patient-desktop.png');
  await page.getByRole('button', { name: 'Iniciar prueba', exact: true }).click();
  // Transcripts are kept by default: this first session opts out to check the summary without content.
  await page.getByLabel('Conservar transcripción de esta evaluación').uncheck();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Iniciar prueba', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Evaluación activa' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  await page.getByLabel('Mensaje del paciente').fill('Continuar con la demostración ficticia.');
  await page.getByRole('button', { name: 'Enviar mensaje' }).click();
  // The simulator runs the URJC protocol: after the greeting it asks for pain (0 to 5).
  await expect(page.getByRole('log').getByText('¿cuánto dolor tiene ahora?', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Pausar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'En pausa', exact: true })).toBeVisible();
  await expect(page.getByLabel('Mensaje del paciente')).toBeDisabled();
  await page.getByRole('button', { name: 'Reanudar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  await capture('artifacts/screenshots/03-session-desktop.png');
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByRole('button', { name: 'Finalizar prueba', exact: true })).toBeVisible();
  await capture('artifacts/screenshots/04-session-tablet-landscape.png');
  await expect(
    page.getByRole('button', { name: 'Finalizar prueba', exact: true }),
  ).toBeInViewport();
  await expect(
    page.getByText('Paciente QA actualizado · QA-005 · Sesión supervisada', { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.setViewportSize({ width: 768, height: 1024 });
  await capture('artifacts/screenshots/05-session-tablet-portrait.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: 'Probar desconexión' }).click();
  await expect(page.getByRole('heading', { name: 'Requiere atención', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reconectar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  const sessionUrl = page.url();
  // Two tabs may watch the same session, but cannot create another assessment.
  const response = await page.request.post('/api/evaluations', {
    headers: { 'X-Neur-Eye': '1' },
    data: {
      patientId: (
        (await page.request.get('/api/patients').then((r) => r.json())) as {
          id: string;
          code: string;
        }[]
      ).find((p) => p.code === 'QA-005')!.id,
      scaleId: 'technical-demo',
      storeTranscript: false,
    },
  });
  expect(response.status()).toBe(409);
  await page.getByRole('button', { name: 'Finalizar prueba', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar cierre' }).click();
  await expect(
    page.getByRole('heading', { name: 'Protocolo guiado · Poner la mesa (URJC)', exact: true }),
  ).toBeVisible();
  // The report opens on its results; the conversation and the notes have their own tabs.
  await expect(page.getByRole('tab', { name: 'Resultados' })).toHaveAttribute('aria-selected', 'true');
  const report = page.getByRole('region', { name: 'Informe clínico' });
  await report.getByRole('button', { name: 'Generar borrador' }).click();
  await report.getByRole('button', { name: 'Editar borrador' }).click();
  await report.getByRole('textbox', { name: 'Síntesis', exact: true }).fill('Primer borrador ficticio revisado.');
  await report.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(report.getByText('Primer borrador ficticio revisado.', { exact: true })).toBeVisible();
  await report.getByRole('button', { name: 'Regenerar', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Regenerar el borrador' });
  await expect(dialog).toBeVisible();
  const evaluationId = new URL(page.url()).hash.split('/').at(-1);
  expect(evaluationId).toBeTruthy();
  const evaluationPath = `/api/evaluations/${evaluationId}`;
  const otherEdit = 'Edición ficticia más reciente que debe conservarse.';
  const latest = await page.request.get(evaluationPath).then((r) => r.json());
  const put = await page.request.put(`${evaluationPath}/clinical-report`, {
    headers: { 'X-Neur-Eye': '1' },
    data: { expectedRevision: latest.clinicalReport.revision, sections: [{ id: 'sintesis', text: otherEdit }] },
  });
  expect(put.ok()).toBe(true);
  await dialog.getByRole('button', { name: 'Regenerar', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(report.getByRole('alert')).toContainText(/borrador ha cambiado/);
  await page.reload();
  await expect(report.getByText(otherEdit, { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^Conversación/ }).click();
  await expect(
    page.getByText('No se ha almacenado el contenido de la conversación.', { exact: false }),
  ).toBeVisible();
  await page.getByRole('tab', { name: 'Observaciones de la terapeuta' }).click();
  await page
    .getByLabel('Observaciones de la evaluación')
    .fill('Flujo técnico completado con datos ficticios.');
  await page.getByRole('button', { name: 'Guardar observaciones' }).click();
  await expect(page.getByText('Observaciones guardadas.', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: 'Observaciones de la terapeuta' }).click();
  await expect(page.getByLabel('Observaciones de la evaluación')).toHaveValue(
    'Flujo técnico completado con datos ficticios.',
  );
  await capture('artifacts/screenshots/06-detail-tablet.png');
  await page.getByRole('button', { name: 'Ver ficha', exact: true }).click();
  await page.getByRole('button', { name: 'Historial de evaluaciones' }).click();
  await expect(
    page.getByRole('button', { name: /Paciente QA actualizado.*Finalizada/ }),
  ).toBeVisible();
  if (await page.getByRole('button', { name: 'Abrir navegación' }).isVisible())
    await page.getByRole('button', { name: 'Abrir navegación' }).click();
  await page.getByRole('navigation').getByRole('button', { name: 'Configuración' }).click();
  await page.getByLabel('Permitir conservar transcripciones').check();
  await page.getByRole('button', { name: 'Guardar configuración' }).click();
  await expect(page.getByText('Cambios guardados', { exact: true })).toBeVisible();
  await capture('artifacts/screenshots/07-settings-tablet.png');
  if (await page.getByRole('button', { name: 'Abrir navegación' }).isVisible())
    await page.getByRole('button', { name: 'Abrir navegación' }).click();
  await page.getByRole('navigation').getByRole('button', { name: 'Pacientes' }).click();
  await page.getByLabel('Buscar pacientes').fill('QA-005');
  await expect(
    page.getByRole('button', { name: 'Paciente QA actualizado', exact: false }).first(),
  ).toBeVisible();
  await expect(page.getByText('Marta · demo', { exact: true })).not.toBeVisible();
  await capture('artifacts/screenshots/08-patients-tablet.png');
  await page
    .getByRole('button', { name: /Paciente QA actualizado/, exact: false })
    .first()
    .click();
  await page.getByRole('button', { name: 'Archivar paciente', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archivar', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Iniciar prueba', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Restaurar paciente', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Restaurar', exact: true }).click();
  await page.getByRole('button', { name: 'Iniciar prueba', exact: true }).click();
  await page.getByLabel('Conservar transcripción de esta evaluación').check();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Iniciar prueba', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Escuchando', exact: true })).toBeVisible();
  await page.getByLabel('Mensaje del paciente').fill('Mensaje ficticio para conservar.');
  await page.getByRole('button', { name: 'Enviar mensaje' }).click();
  // The simulator runs the URJC protocol: after the greeting it asks for pain (0 to 5).
  await expect(page.getByRole('log').getByText('¿cuánto dolor tiene ahora?', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Finalizar prueba', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar cierre' }).click();
  // Closing navigates to the detail on its own: wait for it before moving elsewhere.
  await expect(page).toHaveURL(/#\/evaluations\//);
  await page.getByRole('tab', { name: /^Conversación/ }).click();
  await expect(page.getByText('Mensaje ficticio para conservar.', { exact: true })).toBeVisible();
  await page.goto(sessionUrl);
  await expect(page.getByRole('heading', { name: 'La sesión ha finalizado' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/');
  await expect(page.getByRole('heading', { name: 'Hola, Ana.' })).toBeVisible();
  await capture('artifacts/screenshots/09-dashboard-mobile.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: 'Abrir navegación' }).click();
  await page.getByRole('navigation').getByRole('button', { name: 'Pacientes' }).click();
  await expect(page.getByRole('heading', { name: 'Pacientes', exact: true })).toBeVisible();
  await capture('artifacts/screenshots/10-patients-mobile.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: 'Abrir navegación' }).click();
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Te damos la bienvenida' })).toBeVisible();
  await page.getByLabel('Usuario', { exact: true }).fill('qa-terapeuta');
  await page.getByLabel('Contraseña', { exact: true }).fill('Ficticia-Solo-QA-2026!');
  await page.getByRole('button', { name: 'Entrar en mi espacio' }).click();
  await expect(page.getByRole('heading', { name: 'Hola, Ana.' })).toBeVisible();
  expect(errors).toEqual([]);
});
