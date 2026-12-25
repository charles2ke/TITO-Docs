// The e2e server answers AI requests with a mock OpenAI-compatible API (see e2e/server.ts): text sent with a
// request comes back as "Polished: <text>", and requests without text get a fixed draft.
import { docBlocks, docEditor, expect, pickMenu, snap, test, waitForSync } from './fixtures.ts';

test('the AI assistant rewrites the selection and writes new text in a document', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('template-blank').click();
  await expect(page).toHaveURL(/\/d\/[\w-]+$/);
  await waitForSync(page);

  const editor = docEditor(page);
  await editor.click();
  await page.keyboard.type('our team ship the release on friday');
  await page.keyboard.press('ControlOrMeta+a');

  await pickMenu(page, ['Tools', 'AI assistant…']);
  const dialog = page.getByTestId('ai-dialog');
  await expect(page.getByTestId('ai-provider')).toHaveValue('openai');
  await expect(page.getByTestId('ai-action')).toHaveValue('improve');
  await expect(dialog).toContainText('Uses the selected text (7 words).');
  await page.getByTestId('ai-generate').click();
  await expect(page.getByTestId('ai-result')).toHaveText('Polished: our team ship the release on friday');
  await snap(page, 'ai-assistant');

  await page.getByTestId('ai-replace').click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => docBlocks(page)).toEqual(['Polished: our team ship the release on friday']);

  // Without a selection, "Write" sends only the instruction and inserts the reply at the cursor.
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/ai');
  await page.getByRole('option', { name: /Write with AI/ }).click();
  await expect(page.getByTestId('ai-action')).toHaveValue('write');
  await page.getByTestId('ai-prompt').fill('A welcome line');
  await page.getByTestId('ai-prompt').press('Enter');
  await expect(page.getByTestId('ai-result')).toHaveText('Welcome to TitoDocs, where teams write together.');
  await page.getByTestId('ai-insert').click();
  await expect(editor.locator('strong')).toHaveText('TitoDocs');
  await expect.poll(() => docBlocks(page)).toEqual(['Polished: our team ship the release on friday', 'Welcome to TitoDocs, where teams write together.']);
});

test('the AI assistant summarizes a workspace page below the selection', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Workspace/ }).click();
  await expect(page).toHaveURL(/\/w\/[\w-]+\/[\w-]+$/);
  const paper = page.getByTestId('page-paper');
  await paper.locator('.page-end').click();
  await page.keyboard.type('Launch notes for the beta');
  await page.keyboard.press('Shift+Home');

  await page.getByTestId('page-options').click();
  await page.getByRole('menuitem', { name: 'AI assistant…' }).click();
  await page.getByTestId('ai-action').selectOption('summarize');
  await page.getByTestId('ai-generate').click();
  await expect(page.getByTestId('ai-result')).toHaveText('Polished: Launch notes for the beta');
  await page.getByTestId('ai-insert').click();
  await expect(page.getByTestId('ai-dialog')).toBeHidden();
  const blocks = paper.locator('.tiptap > p');
  await expect(blocks.filter({ hasText: 'Launch notes for the beta' })).toHaveCount(2);
  await expect(blocks.last()).toHaveText('Polished: Launch notes for the beta');
});
