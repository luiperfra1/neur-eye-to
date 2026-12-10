import { test, expect } from '@playwright/test';
import { login, openSession, startStack, type Stack } from '../support/harness';

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack();
});
test.afterAll(async () => {
  await stack.stop();
});

test('model settings: a missing Ollama model is downloaded with progress and then becomes the one in use', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
  await login(page, stack);
  await page.goto(`${stack.home}#/settings`);

  const section = page.getByRole('region', { name: 'Modelo de lenguaje' });
  await expect(section.getByTestId('llm-active')).toHaveText(/Modelo local.*qwen3\.5:9b/);
  // Without a key Gemini cannot be chosen, and the page says why.
  await expect(section.getByRole('radio', { name: /Gemini/ })).toBeDisabled();
  await expect(section.getByText('hace falta una GEMINI_API_KEY')).toBeVisible();

  await section.getByRole('combobox').selectOption({ label: 'Otro modelo de Ollama…' });
  await section.getByLabel('Nombre del modelo en Ollama').fill('llama3.2:3b');
  await expect(section.getByText('Este modelo no está instalado')).toBeVisible();
  await section.getByRole('button', { name: 'Aplicar modelo' }).click();

  await expect(section.getByRole('status')).toContainText('Descargando llama3.2:3b');
  await expect(section.getByTestId('llm-active')).toHaveText(/llama3\.2:3b/, { timeout: 10000 });
  await expect(section.getByRole('status')).toHaveCount(0);
  expect(stack.service.llm.selections).toEqual([{ provider: 'ollama', ollamaModel: 'llama3.2:3b' }]);
  // Now installed: listed without the «no instalado» mark and selected.
  await expect(section.getByRole('combobox')).toHaveValue('llama3.2:3b');

  // An evaluation in progress keeps its model: the change is refused and nothing reaches the service.
  await openSession(page, stack);
  await page.goto(`${stack.home}#/settings`);
  await section.getByRole('combobox').selectOption('qwen3.5:9b');
  await section.getByRole('button', { name: 'Aplicar modelo' }).click();
  await expect(section.getByRole('alert')).toContainText('evaluación en curso');
  expect(stack.service.llm.selections).toHaveLength(1);
  expect(errors).toEqual([]);
});
