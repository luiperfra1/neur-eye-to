import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { CLINICAL_FIXTURE, seedClinicalFixture } from './support/clinical-fixture';
import { QA_DATABASE } from './support/qa-database';

const USER = { name: 'Ana · QA', username: 'qa-terapeuta', password: 'Ficticia-Solo-QA-2026!' };

/** Same QA account as the application test: created here when this file runs on its own. */
async function signIn(page: Page) {
  await page.goto('/');
  const first = page.getByRole('heading', { name: 'Prepara tu espacio' });
  await expect(first.or(page.getByRole('heading', { name: 'Te damos la bienvenida' }))).toBeVisible();
  if (await first.isVisible()) {
    await page.getByLabel('Nombre de la terapeuta').fill(USER.name);
    await page.getByLabel('Usuario', { exact: true }).fill(USER.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Crear cuenta local' }).click();
  } else {
    await page.getByLabel('Usuario', { exact: true }).fill(USER.username);
    await page.getByLabel('Contraseña', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Entrar en mi espacio' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Hola, Ana.' })).toBeVisible();
}

// Written here rather than when the server starts: the application test begins with no patients at all.
test.beforeAll(() => seedClinicalFixture(QA_DATABASE));

test('clinical report: draft with speech indicators, edit, sign, print and a signed annex', async ({ page }) => {
  mkdirSync('artifacts/screenshots', { recursive: true });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page);

  await page.goto(`/#/evaluations/${CLINICAL_FIXTURE.currentId}`);
  await expect(page.getByRole('tab', { name: 'Resultados' })).toHaveAttribute('aria-selected', 'true');
  const report = page.locator('section.clinical-report');
  await expect(report.getByRole('heading', { name: 'Informe clínico' })).toBeVisible();
  await report.getByRole('button', { name: 'Generar borrador' }).click();
  await expect(report.getByText('Borrador · pendiente de firma')).toBeVisible();

  // Mock mode has no writer: every section comes from the rules, the speech one included.
  for (const title of ['Síntesis', 'Hallazgos por dominio', 'Habla y expresión', 'Evolución', 'Recomendaciones', 'Limitaciones'])
    await expect(report.getByRole('heading', { level: 4, name: new RegExp(`^${title}`) })).toBeVisible();
  await expect(report.getByText('Se analizó cómo habló la persona, no lo que dijo', { exact: false })).toBeVisible();
  await expect(report.getByText('Se compara con 1 valoración anterior con medidas de habla', { exact: false })).toBeVisible();
  await expect(report.getByText(/valorar el estado de ánimo \(variable 16 · referencia: DASS-21/)).toBeVisible();
  await expect(report.getByText('no establecen un diagnóstico', { exact: false })).toBeVisible();

  // The data behind the text: one table per speech profile, with the previous value and the change.
  await report.getByText('Datos en los que se basa el informe').click();
  const mood = report.getByRole('table', { name: /Habla · Ritmo y prosodia/ });
  await expect(mood).toBeVisible();
  await expect(report.getByRole('table', { name: /Habla · Articulación y voz/ })).toBeVisible();
  await expect(report.getByRole('table', { name: /Habla · Lenguaje y coherencia/ })).toBeVisible();
  const rate = mood.getByRole('row', { name: /Velocidad de habla/ });
  await expect(rate.getByRole('cell').nth(0)).toHaveText('3,9 síl/s');
  await expect(rate.getByRole('cell').nth(1)).toHaveText('4,6 síl/s');
  await expect(rate.getByRole('cell').nth(2)).toContainText('en la dirección descrita');
  await report.getByText('Fuentes de los indicadores de habla').click();
  await expect(report.getByRole('link', { name: 'doi:10.1016/j.biopsych.2012.03.015' })).toHaveAttribute(
    'href',
    'https://doi.org/10.1016/j.biopsych.2012.03.015',
  );
  await page.screenshot({ path: 'artifacts/screenshots/11-clinical-draft-desktop.png', fullPage: true, animations: 'disabled' });

  // The clinician edits; regenerating would lose the edit, so it asks first.
  await report.getByRole('button', { name: 'Editar borrador' }).click();
  await report.getByRole('textbox', { name: 'Síntesis' }).fill('Síntesis revisada por la terapeuta (caso ficticio).');
  await report.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(report.getByText('Síntesis revisada por la terapeuta (caso ficticio).')).toBeVisible();
  await expect(report.getByRole('heading', { level: 4, name: /^Síntesis/ })).toContainText('Editado por la terapeuta');
  await report.getByRole('button', { name: 'Regenerar' }).click();
  await page.getByRole('dialog', { name: 'Regenerar el borrador' }).getByRole('button', { name: 'Conservar mis cambios' }).click();
  await expect(report.getByText('Síntesis revisada por la terapeuta (caso ficticio).')).toBeVisible();

  await report.getByRole('button', { name: 'Firmar y elevar a definitivo' }).click();
  await page.getByRole('dialog', { name: 'Firmar el informe clínico' }).getByRole('button', { name: 'Firmar', exact: true }).click();
  await expect(report.getByText('Definitivo', { exact: true })).toBeVisible();
  await expect(report.getByText(`Firmado por ${USER.name}`, { exact: false })).toBeVisible();
  await expect(report.getByRole('button', { name: 'Editar borrador' })).toHaveCount(0);
  await expect(report.getByRole('button', { name: 'Regenerar' })).toHaveCount(0);

  // Printing opens every collapsed block (a closed <details> prints as its title alone) and restores them after.
  const data = report.locator('details.clinical-data');
  await data.getByText('Datos en los que se basa el informe').click();
  await expect(data).not.toHaveAttribute('open', '');
  const closedBlocks = () => page.evaluate(() => document.querySelectorAll('details:not([open])').length);
  expect(await closedBlocks()).toBeGreaterThan(0);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  expect(await closedBlocks()).toBe(0);
  await page.emulateMedia({ media: 'print' });
  await expect(report.getByRole('table', { name: /Habla · Ritmo y prosodia/ })).toBeVisible();
  await expect(report.getByRole('link', { name: 'doi:10.1016/j.biopsych.2012.03.015' })).toBeVisible();
  await expect(report.getByRole('button', { name: 'Añadir anexo' })).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(data).not.toHaveAttribute('open', '');

  // After the signature the report only takes signed annexes; the signed text stays as it was.
  await report.getByRole('button', { name: 'Añadir anexo' }).click();
  const form = report.getByRole('form', { name: 'Nuevo anexo' });
  await form.getByRole('button', { name: 'Firmar anexo' }).click();
  await expect(report.getByRole('alert')).toHaveText('Escriba el texto del anexo.');
  await expect(form.getByRole('radio', { name: 'Rectificación' })).toBeChecked();
  await form.getByLabel('Se refiere a').selectOption({ label: 'Evolución' });
  await form.getByLabel('Texto del anexo').fill('La marca de 6.3 se registró por un error de la tableta (caso ficticio).');
  await form.getByRole('button', { name: 'Firmar anexo' }).click();
  const confirm = page.getByRole('dialog', { name: 'Firmar el anexo' });
  await expect(confirm).toContainText('anexo 1 (rectificación de «Evolución»)');
  await confirm.getByRole('button', { name: 'Firmar anexo' }).click();
  const annexes = report.locator('.clinical-addenda');
  await expect(annexes.getByText('Anexo 1 · Rectificación de «Evolución»')).toBeVisible();
  await expect(annexes.getByText(`firmado por ${USER.name}`, { exact: false })).toBeVisible();
  await expect(annexes.getByText('La marca de 6.3 se registró por un error de la tableta (caso ficticio).')).toBeVisible();

  await report.getByRole('button', { name: 'Añadir anexo' }).click();
  await form.getByRole('radio', { name: 'Ampliación' }).check();
  await form.getByLabel('Texto del anexo').fill('La familia refiere buen ánimo en casa (caso ficticio).');
  await form.getByRole('button', { name: 'Firmar anexo' }).click();
  await confirm.getByRole('button', { name: 'Firmar anexo' }).click();
  await expect(annexes.getByText('Anexo 2 · Ampliación del informe')).toBeVisible();

  // Everything is stored: after a reload the signed report, its edit and both annexes are there.
  await page.reload();
  await expect(report.getByText('Definitivo', { exact: true })).toBeVisible();
  await expect(report.getByText('Síntesis revisada por la terapeuta (caso ficticio).')).toBeVisible();
  await expect(annexes.locator('.clinical-addendum')).toHaveCount(2);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(annexes.getByText('Anexo 2 · Ampliación del informe')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/screenshots/12-clinical-signed-mobile.png', fullPage: true, animations: 'disabled' });
  expect(errors).toEqual([]);
});
