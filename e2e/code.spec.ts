import type { Locator, Page } from '@playwright/test';
import { expect, pickMenu, snap, test, waitForSync } from './fixtures.ts';

const editorLines = (page: Page): Locator => page.getByTestId('code-editor').locator('.cm-line');

async function newCodeFile(page: Page, template: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: template, exact: true }).click();
  await expect(page).toHaveURL(/\/code\/[\w-]+$/);
  await waitForSync(page);
}

test('opens a Python script with syntax highlighting', async ({ page }) => {
  await newCodeFile(page, 'Python script');
  await expect(page.getByRole('textbox', { name: 'File name' })).toHaveValue('main.py');
  await expect(page.getByTestId('status-language')).toHaveText('Python');
  await expect(editorLines(page).first()).toHaveText('def main() -> None:');
  // Highlighted keywords get a span of their own.
  await expect(editorLines(page).first().locator('span', { hasText: /^def$/ })).toBeVisible();
  await snap(page, 'code-python');
});

test('cache write failures do not discard successful network responses', async ({ page, context }) => {
  await newCodeFile(page, 'Text file');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const worker = context.serviceWorkers()[0];
  if (!worker) throw new Error('Service worker did not start');

  await worker.evaluate(() => {
    const original = Cache.prototype.put;
    const state = globalThis as typeof globalThis & { restoreCachePut?: () => void; failedCacheWrites?: number };
    state.failedCacheWrites = 0;
    state.restoreCachePut = () => {
      Cache.prototype.put = original;
    };
    Cache.prototype.put = function () {
      state.failedCacheWrites!++;
      return Promise.reject(new DOMException('Cache storage is full', 'QuotaExceededError'));
    };
  });

  try {
    await page.goto('/');
    await expect(page).toHaveURL(/\/$/);

    const assetUrl = await page.evaluate(() =>
      performance.getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((url) => new URL(url).pathname.startsWith('/assets/')),
    );
    if (!assetUrl) throw new Error('No loaded app asset found');

    await page.evaluate(async (url) => {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        await cache.delete(url);
      }
    }, assetUrl);

    const responses = await page.evaluate(async (url) => {
      const asset = await fetch(url);
      const shell = await fetch('/theme-init.js');
      return { asset: asset.status, shell: shell.status };
    }, assetUrl);
    expect(responses.asset).toBe(200);
    expect(responses.shell).toBe(200);
    expect(await worker.evaluate(() =>
      (globalThis as typeof globalThis & { failedCacheWrites?: number }).failedCacheWrites,
    )).toBeGreaterThanOrEqual(3);
  } finally {
    await worker.evaluate(() => {
      (globalThis as typeof globalThis & { restoreCachePut?: () => void }).restoreCachePut?.();
    });
  }
});

test('edits text with Notepad++ style line tools, search and tabs', async ({ page }) => {
  await newCodeFile(page, 'Text file');
  const name = page.getByRole('textbox', { name: 'File name' });
  await name.fill('fruits.txt');
  await name.press('Enter');

  const content = page.getByTestId('code-editor').locator('.cm-content');
  await content.click();
  await page.keyboard.insertText('pear\napple\nfig\napple');
  await expect(page.getByTestId('status-size')).toHaveText('Length: 20 · Lines: 4');

  await pickMenu(page, ['Edit', 'Line operations', 'Remove duplicate lines']);
  await expect(editorLines(page)).toHaveText(['pear', 'apple', 'fig']);
  await pickMenu(page, ['Edit', 'Line operations', 'Sort lines lexicographically ascending']);
  await expect(editorLines(page)).toHaveText(['apple', 'fig', 'pear']);
  await content.click();
  await page.keyboard.press('ControlOrMeta+a');
  await pickMenu(page, ['Edit', 'Convert case to', 'UPPERCASE']);
  await expect(editorLines(page)).toHaveText(['APPLE', 'FIG', 'PEAR']);

  await pickMenu(page, ['Search', 'Replace…']);
  const search = page.getByTestId('code-search');
  await search.getByTestId('code-search-mode').selectOption('regexp');
  await search.getByTestId('code-find-input').fill('^\\w{4}$');
  await expect(search.getByTestId('code-find-status')).toHaveText(/^1 (result|of 1)$/);
  await search.getByTestId('code-replace-input').fill('PLUM');
  await snap(page, 'code-search');
  await search.getByTestId('code-replace-all').click();
  await expect(editorLines(page)).toHaveText(['APPLE', 'FIG', 'PLUM']);

  // Files open in tabs, like in Notepad++.
  const tabs = page.getByTestId('code-tabs');
  await expect(tabs.getByRole('link', { name: 'fruits.txt' })).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('code-new-tab').click();
  await expect(tabs.getByRole('link', { name: 'untitled.txt' })).toHaveAttribute('aria-current', 'page');
  await waitForSync(page);
  await expect(page.getByTestId('status-size')).toHaveText('Length: 0 · Lines: 1');
  await tabs.getByRole('link', { name: 'fruits.txt' }).click();
  await expect(editorLines(page)).toHaveText(['APPLE', 'FIG', 'PLUM']);
  await snap(page, 'code-tabs');

  await page.reload();
  await waitForSync(page);
  await expect(editorLines(page)).toHaveText(['APPLE', 'FIG', 'PLUM']);
  await expect(tabs.getByRole('link')).toHaveCount(2);
});

test('keeps keyboard focus in Compare and restores it when closed', async ({ page }) => {
  await newCodeFile(page, 'Text file');
  await pickMenu(page, ['Tools', 'Compare…']);
  await page.getByRole('radio', { name: 'Pasted text' }).check();
  await page.getByTestId('compare-paste').fill('other text');
  await page.getByRole('button', { name: 'Compare', exact: true }).click();

  const compare = page.getByTestId('compare-view');
  await expect(compare).toBeVisible();
  await page.getByTestId('code-editor').locator('.cm-content').evaluate((element) => (element as HTMLElement).focus());
  expect(await compare.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    expect(await compare.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await snap(page, 'code-compare');
  await compare.getByRole('button', { name: 'Close compare' }).click();
  await expect(compare).toHaveCount(0);
  await expect(page.getByTestId('code-editor').locator('.cm-content')).toBeFocused();
});

test('ignores stale file metadata when switching tabs quickly', async ({ page }) => {
  await newCodeFile(page, 'Text file');
  const tabs = page.getByTestId('code-tabs');
  const filename = page.getByRole('textbox', { name: 'File name' });
  await filename.fill('first.txt');
  await filename.press('Enter');
  const firstId = new URL(page.url()).pathname.split('/').pop()!;

  await page.getByTestId('code-new-tab').click();
  await expect(page).toHaveURL(/\/code\/[\w-]+$/);
  const secondId = new URL(page.url()).pathname.split('/').pop()!;
  await waitForSync(page);

  let releaseResponse!: () => void;
  let notifyResponseStarted!: () => void;
  const responseStarted = new Promise<void>((resolve) => {
    notifyResponseStarted = resolve;
  });
  const responseHeld = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route((url) => url.pathname === `/api/files/${firstId}`, async (route) => {
    notifyResponseStarted();
    await responseHeld;
    await route.continue();
  });
  await tabs.getByRole('link', { name: 'first.txt' }).click();
  await responseStarted;
  await page.goBack();
  await waitForSync(page);
  releaseResponse();

  await expect(filename).toHaveValue('untitled.txt');
  await waitForSync(page);
  await page.unroute((url) => url.pathname === `/api/files/${firstId}`);
});

test('previews Markdown files live, without running embedded HTML', async ({ page }) => {
  await newCodeFile(page, 'Markdown');
  await expect(page.getByTestId('status-language')).toHaveText('Markdown');
  await expect(page.getByTestId('markdown-preview')).toHaveCount(0);

  const content = page.getByTestId('code-editor').locator('.cm-content');
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(
    '\n## Features\n\n- **Bold** item\n- [x] Done task\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n<img src="x" onerror="window.__xss = 1">\n<script>window.__xss = 2</script>\n<div style="position:fixed;inset:0"><span style="color:red">Safe text</span></div>\n',
  );

  await page.getByTestId('tool-markdown-preview').click();
  const preview = page.getByTestId('markdown-preview');
  await expect(preview.locator('h1')).toHaveText('Project');
  await expect(preview.locator('h2')).toHaveText('Features');
  await expect(preview.locator('li strong')).toHaveText('Bold');
  await expect(preview.locator('input[type="checkbox"]')).toBeChecked();
  await expect(preview.locator('input[type="checkbox"]')).toBeDisabled();
  await expect(preview.locator('td')).toHaveText(['1', '2']);
  await expect(preview.locator('script')).toHaveCount(0);
  await expect(preview.locator('[onerror]')).toHaveCount(0);
  await expect(preview.locator('div div')).toContainText('Safe text');
  await expect(preview.locator('div div[style], div span[style]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

  // The preview follows edits as they happen.
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('\n\n### Live update\n');
  await expect(preview.locator('h3')).toHaveText('Live update');
  await snap(page, 'code-markdown-preview');

  // The View menu turns it off again, and the choice is remembered.
  await pickMenu(page, ['View', 'Markdown preview']);
  await expect(preview).toHaveCount(0);
  await page.reload();
  await waitForSync(page);
  await expect(page.getByTestId('markdown-preview')).toHaveCount(0);
  await expect(page.getByTestId('tool-markdown-preview')).toBeVisible();
});

test('only offers the Markdown preview for Markdown files', async ({ page }) => {
  await newCodeFile(page, 'Python script');
  await expect(page.getByTestId('tool-markdown-preview')).toHaveCount(0);
});
