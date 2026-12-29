// Editing without a connection, and merging the changes once it is back.
import type { Page } from '@playwright/test';
import { addMember, createFile, docBlocks, docEditor, expect, snap, test, waitForSync } from './fixtures';

/** Waits until the service worker has stored the app, which happens in the background after the first visit. */
async function appStored(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    if (!navigator.serviceWorker.controller) return false;
    const names = (await caches.keys()).filter((name) => name.startsWith('titodocs-app'));
    const stored = (
      await Promise.all(names.map(async (name) => (await (await caches.open(name)).keys()).map((request) => request.url)))
    ).flat();
    const loaded = performance.getEntriesByType('resource').map((entry) => entry.name);
    return loaded.filter((url) => url.includes('/assets/')).every((url) => stored.includes(url));
  });
}

const offlineStatus = (page: Page) => expect(page.getByTestId('save-status')).toHaveText(/Offline/);

test('edits made offline survive a reload and merge with what others wrote meanwhile', async ({ page, context, openAs }) => {
  const file = await createFile(page, { type: 'doc', title: 'Field notes' });
  await addMember(page, file.id, 'victor', 'editor');
  await page.goto(`/d/${file.id}`);
  await waitForSync(page);
  await docEditor(page).click();
  await page.keyboard.type('First line');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second line');
  await waitForSync(page);
  await appStored(page);

  const victor = await openAs('victor');
  await victor.goto(`/d/${file.id}`);
  await expect.poll(() => docBlocks(victor)).toEqual(['First line', 'Second line']);

  await context.setOffline(true);
  await offlineStatus(page);
  await docEditor(page).getByText('First line').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' written offline');

  await docEditor(victor).getByText('Second line').click();
  await victor.keyboard.press('End');
  await victor.keyboard.type(' by Victor');

  await page.reload();
  await expect.poll(() => docBlocks(page), { timeout: 15_000 }).toEqual(['First line written offline', 'Second line']);
  await offlineStatus(page);
  const backupKey = await page.evaluate((id) =>
    Object.keys(localStorage).find((key) => key.startsWith('titodocs-latest:') && key.endsWith(`:${id}`)), file.id);
  expect(backupKey).toBeTruthy();
  await page.reload();
  await expect.poll(() => docBlocks(page), { timeout: 15_000 }).toEqual(['First line written offline', 'Second line']);
  expect(await page.evaluate((key) => localStorage.getItem(key!), backupKey)).toBeTruthy();
  await docEditor(page).getByText('First line').click();
  await page.keyboard.press('End');
  await page.keyboard.type(', twice');
  await snap(page, 'offline-document');
  expect(await docBlocks(victor)).toEqual(['First line', 'Second line by Victor']);

  await context.setOffline(false);
  const merged = ['First line written offline, twice', 'Second line by Victor'];
  await expect.poll(() => docBlocks(page), { timeout: 20_000 }).toEqual(merged);
  await expect.poll(() => docBlocks(victor)).toEqual(merged);
  await waitForSync(page);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key!), backupKey)).toBeNull();
});

test('changes in a file that is closed again are sent from the home page', async ({ page, context }) => {
  const file = await createFile(page, { type: 'code', title: 'offline.txt' });
  await page.goto(`/code/${file.id}`);
  await waitForSync(page);
  await page.goto('/');
  await expect(page.getByText('offline.txt').first()).toBeVisible();
  await page.goto(`/code/${file.id}`);
  await waitForSync(page);
  await appStored(page);

  await context.setOffline(true);
  await offlineStatus(page);
  await page.locator('.cm-content').click();
  const text = `train${file.id.replace(/[^a-z0-9]/gi, '')}`;
  await page.keyboard.type(text);
  await page.goto('/');
  await expect(page.getByText("You're offline.")).toBeVisible();
  await expect(page.getByText('offline.txt').first()).toBeVisible();
  await snap(page, 'offline-home');

  await context.setOffline(false);
  await expect
    .poll(async () => (await (await page.request.get(`/api/files?q=${text}`)).json()).files?.length, { timeout: 25_000 })
    .toBe(1);
});

test('a file that was never opened here says so, and signing out warns about unsent changes', async ({ page, context }) => {
  const opened = await createFile(page, { type: 'doc', title: 'Opened before' });
  const other = await createFile(page, { type: 'doc', title: 'Never opened' });
  await page.goto(`/d/${opened.id}`);
  await waitForSync(page);
  await appStored(page);
  await context.setOffline(true);
  await offlineStatus(page);
  await docEditor(page).click();
  await page.keyboard.type('unsent');
  await page.goto(`/d/${other.id}`);
  await expect(page.getByRole('heading', { name: "This file isn't available offline" })).toBeVisible();

  await page.goto('/');
  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByRole('dialog', { name: 'Sign out and lose changes?' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  // The session can't be ended without the server, so nothing is deleted.
  await expect(page.getByText(/Couldn't reach the server/).last()).toBeVisible();
  await context.setOffline(false);
});

test('blocked localStorage does not prevent signing out or checking pending edits', async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  const username = `offline-blocked-storage-${Date.now().toString(36)}`;
  const registered = await page.request.post('/api/auth/register', {
    data: { username, password: 'a-long-password', displayName: 'Offline Blocked Storage' },
  });
  expect(registered.status()).toBe(201);
  const file = await createFile(page, { type: 'doc', title: 'Storage blocked' });
  await page.goto(`/d/${file.id}`);
  await waitForSync(page);

  await page.evaluate(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
    });
  });

  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByTestId('sign-out').click();
  await expect(page).toHaveURL(/\/login$/);
  await context.close();
});

test('signing out does not recreate a saved room backup while navigating away', async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  const username = `offline-signout-${Date.now().toString(36)}`;
  const registered = await page.request.post('/api/auth/register', {
    data: { username, password: 'a-long-password', displayName: 'Offline Signout' },
  });
  expect(registered.status()).toBe(201);
  const file = await createFile(page, { type: 'doc', title: 'Signed out cleanly' });
  await page.goto(`/d/${file.id}`);
  await waitForSync(page);
  await docEditor(page).click();
  await page.keyboard.type('Already saved');
  await waitForSync(page);

  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByTestId('sign-out').click();
  await expect(page).toHaveURL(/\/login$/);
  const recent = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('titodocs-latest:')));
  expect(recent).toEqual([]);
  await context.close();
});

test('updates received from the server are not treated as unsent local edits', async ({ page, context, openAs }) => {
  const file = await createFile(page, { type: 'doc', title: 'Remote update' });
  await addMember(page, file.id, 'victor', 'editor');
  await page.goto(`/d/${file.id}`);
  await waitForSync(page);
  await appStored(page);

  const victor = await openAs('victor');
  await victor.goto(`/d/${file.id}`);
  await waitForSync(victor);
  await docEditor(victor).click();
  await victor.keyboard.type('Written by Victor');
  await expect(docEditor(page).getByText('Written by Victor')).toBeVisible();
  await page.waitForTimeout(100);

  await context.setOffline(true);
  await page.reload();
  await expect(docEditor(page).getByText('Written by Victor')).toBeVisible();
  await page.goto('/');
  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByRole('dialog', { name: 'Sign out and lose changes?' })).toHaveCount(0);
  await expect(page.getByText(/Couldn't reach the server/).last()).toBeVisible();
  await context.setOffline(false);
});

test('losing edit access while offline shows the current version instead', async ({ page, openAs }) => {
  const file = await createFile(page, { type: 'doc', title: 'Access lowered' });
  await addMember(page, file.id, 'victor', 'editor');
  const victor = await openAs('victor');
  await victor.goto(`/d/${file.id}`);
  await waitForSync(victor);
  await docEditor(victor).click();
  await victor.keyboard.type('Accepted.');
  await waitForSync(victor);
  await victor.context().setOffline(true);
  await offlineStatus(victor);
  await victor.keyboard.type(' Refused.');
  await addMember(page, file.id, 'victor', 'viewer');
  await victor.context().setOffline(false);
  await expect(victor.getByText(/Some of your changes weren't saved/)).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => docBlocks(victor)).toEqual(['Accepted.']);
  await expect(victor.getByTestId('save-status')).toHaveText(/View only/);
});

for (const failure of ['getter', 'write'] as const) {
  test(`discarding refused edits works when session storage ${failure} fails`, async ({ page, openAs }) => {
    const file = await createFile(page, { type: 'doc', title: `Refused with blocked ${failure}` });
    await addMember(page, file.id, 'victor', 'editor');
    const victor = await openAs('victor');
    await victor.goto(`/d/${file.id}`);
    await waitForSync(victor);
    await docEditor(victor).click();
    await victor.keyboard.type('Accepted.');
    await waitForSync(victor);
    await victor.context().setOffline(true);
    await offlineStatus(victor);
    await victor.keyboard.type(' Refused.');
    await addMember(page, file.id, 'victor', 'viewer');
    let warned = false;
    victor.on('dialog', (dialog) => {
      warned = dialog.message().includes("Some of your changes weren't saved");
      void dialog.accept();
    });
    await victor.evaluate((kind) => {
      if (kind === 'getter') {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get() { throw new DOMException('Storage blocked', 'SecurityError'); },
        });
      } else {
        const storage = window.sessionStorage;
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (this === storage) throw new DOMException('Storage full', 'QuotaExceededError');
          return original.call(this, key, value);
        };
      }
    }, failure);
    await victor.context().setOffline(false);
    await expect.poll(() => docBlocks(victor), { timeout: 20_000 }).toEqual(['Accepted.']);
    await expect(victor.getByTestId('save-status')).toHaveText(/View only/);
    expect(warned).toBe(true);
  });
}

test('a block dragged while someone else types in it keeps their text', async ({ page, context, openAs }) => {
  const workspace = await createFile(page, { type: 'workspace', title: 'Drag offline' });
  await addMember(page, workspace.id, 'victor', 'editor');
  const target = await createFile(page, { type: 'page', workspaceId: workspace.id, title: 'Plan' });
  const editor = (of: Page) => of.locator('.tiptap').first();
  const blocks = (of: Page) =>
    editor(of).evaluate((root) =>
      Array.from(root.querySelectorAll(':scope > p'), (block) => {
        const copy = block.cloneNode(true) as Element;
        copy.querySelectorAll('.collaboration-carets__caret').forEach((caret) => caret.remove());
        return copy.textContent ?? '';
      }).filter(Boolean),
    );
  await page.goto(`/w/${workspace.id}/${target.id}`);
  await waitForSync(page);
  await editor(page).click();
  for (const line of ['Alpha', 'Bravo', 'Charlie']) {
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }
  await waitForSync(page);
  const victor = await openAs('victor');
  await victor.goto(`/w/${workspace.id}/${target.id}`);
  await expect.poll(() => blocks(victor)).toEqual(['Alpha', 'Bravo', 'Charlie']);

  // Maria drags while offline; Victor types in the same block.
  await context.setOffline(true);
  await offlineStatus(page);
  await editor(victor).getByText('Charlie').click();
  await victor.keyboard.press('End');
  await victor.keyboard.type(' and more');

  await editor(page).getByText('Charlie').hover();
  const handle = page.locator('.drag-handle');
  await expect(handle).toBeVisible();
  const from = (await handle.boundingBox())!;
  const to = (await editor(page).getByText('Alpha').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 2, to.y + 12, { steps: 8 });
  await page.mouse.move(to.x + 2, to.y + 4, { steps: 3 });
  await page.mouse.up();
  await expect.poll(() => blocks(page)).toEqual(['Charlie', 'Alpha', 'Bravo']);

  // Undo and redo work like for any other change.
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => blocks(page)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(() => blocks(page)).toEqual(['Charlie', 'Alpha', 'Bravo']);

  await context.setOffline(false);
  const merged = ['Charlie and more', 'Alpha', 'Bravo'];
  await expect.poll(() => blocks(page), { timeout: 20_000 }).toEqual(merged);
  await expect.poll(() => blocks(victor)).toEqual(merged);
  await snap(page, 'offline-block-drag-merged');
});
