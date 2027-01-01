import type { Page } from '@playwright/test';
import { addMember, createFile, docBlocks, docEditor, expect, snap, test, USERS, waitForSync } from './fixtures.ts';

const openShareDialog = async (page: Page, title: string) => {
  await page.getByRole('banner').getByRole('button', { name: 'Share' }).click();
  return page.getByRole('dialog', { name: `Share “${title}”` });
};

test('reconnects when recovery finishes before the old socket closes', async ({ page, browser, baseURL }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Fast recovery' });
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);

  const context = await browser.newContext({ baseURL });
  try {
    expect((await context.request.post('/api/auth/login', { data: USERS.maria })).status()).toBe(200);
    const editor = await context.newPage();
    await editor.addInitScript(() => {
      const originalClose = WebSocket.prototype.close;
      WebSocket.prototype.close = function (code, reason) {
        Object.assign(window, { releaseSocketClose: () => originalClose.call(this, code, reason) });
      };
    });
    await editor.goto(`/d/${doc.id}`);
    await waitForSync(editor);
    expect((await context.request.post('/api/auth/login', { data: USERS.victor })).status()).toBe(200);
    await editor.getByRole('button', { name: `Account: ${USERS.maria.displayName}` }).click();
    await editor.getByText('Profile & password…', { exact: true }).click();
    const profile = editor.getByRole('dialog', { name: 'Profile', exact: true });
    await profile.getByRole('button', { name: 'Save profile', exact: true }).click();
    const recovery = editor.getByRole('dialog', { name: 'Sign in again' });
    await expect(recovery).toBeVisible();
    await expect.poll(() => editor.evaluate(() => typeof (window as unknown as { releaseSocketClose?: unknown }).releaseSocketClose)).toBe('function');
    await recovery.getByLabel('Password').fill(USERS.maria.password);
    await recovery.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(recovery).toHaveCount(0);
    await editor.evaluate(() => (window as unknown as { releaseSocketClose: () => void }).releaseSocketClose());
    await expect(editor.getByTestId('save-status')).toContainText('Offline');
    await waitForSync(editor);
    await profile.getByRole('button', { name: 'Close', exact: true }).click();
    await docEditor(editor).click();
    await editor.keyboard.type('Reconnected after fast sign-in.');
    await expect(docEditor(page)).toContainText('Reconnected after fast sign-in.');
  } finally {
    await context.close();
  }
});

test('disconnects collaboration on an account mismatch and preserves the open editor', async ({ page, browser, baseURL }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Account mismatch recovery' });
  await addMember(page, doc.id, 'victor', 'editor');
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);

  const context = await browser.newContext({ baseURL });
  try {
    expect((await context.request.post('/api/auth/login', { data: USERS.maria })).status()).toBe(200);
    const editor = await context.newPage();
    await editor.goto(`/d/${doc.id}`);
    await waitForSync(editor);

    let releaseReload!: () => void;
    let notifyReload!: () => void;
    const reloadStarted = new Promise<void>((resolve) => { notifyReload = resolve; });
    const allowReload = new Promise<void>((resolve) => { releaseReload = resolve; });
    await editor.route(`**/api/files/${doc.id}`, async (route) => {
      notifyReload();
      await allowReload;
      await route.continue();
    });
    expect((await page.request.put(`/api/files/${doc.id}/sharing`, { data: { linkAccess: 'view' } })).status()).toBe(200);
    await reloadStarted;
    expect((await context.request.post('/api/auth/login', { data: USERS.victor })).status()).toBe(200);

    await editor.getByRole('button', { name: `Account: ${USERS.maria.displayName}` }).click();
    await editor.getByText('Profile & password…', { exact: true }).click();
    const profile = editor.getByRole('dialog', { name: 'Profile', exact: true });
    await profile.getByRole('button', { name: 'Save profile', exact: true }).click();
    const recovery = editor.getByRole('dialog', { name: 'Sign in again' });
    await expect(recovery).toBeVisible();
    const reloadFinished = editor.waitForResponse((response) =>
      response.request().method() === 'GET' && response.url().endsWith(`/api/files/${doc.id}`));
    releaseReload();
    await reloadFinished;
    await expect(editor.getByTestId('save-status')).toContainText('Offline');
    await expect(docEditor(editor)).toBeVisible();
    await recovery.getByRole('button', { name: 'Close', exact: true }).click();
    await profile.getByRole('button', { name: 'Close', exact: true }).click();
    await docEditor(editor).click();
    await editor.keyboard.type('Keep this edit until the original account returns.');
    await expect(docEditor(page)).not.toContainText('Keep this edit until the original account returns.');

    await editor.getByRole('alert').getByRole('button', { name: 'Sign in', exact: true }).click();
    await recovery.getByLabel('Password').fill(USERS.maria.password);
    await recovery.getByRole('button', { name: 'Sign in' }).click();
    await expect(recovery).toHaveCount(0);
    await expect(docEditor(page)).toContainText('Keep this edit until the original account returns.');
  } finally {
    await context.close();
  }
});

test('recovers unsaved edits after the session ends without switching accounts', async ({ page, browser }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Session recovery' });
  await addMember(page, doc.id, 'victor', 'editor');
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);

  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const login = await context.request.post('/api/auth/login', { data: USERS.maria });
    expect(login.status()).toBe(200);
    const editor = await context.newPage();
    await editor.goto(`/d/${doc.id}`);
    await waitForSync(editor);
    await context.setOffline(true);
    await docEditor(editor).click();
    await editor.keyboard.type('Pending edits survive sign-in.');
    await expect(docEditor(editor)).toContainText('Pending edits survive sign-in.');
    await expect(editor.getByRole('dialog', { name: 'Sign in again' })).toHaveCount(0);

    expect((await context.request.post('/api/auth/logout')).status()).toBe(200);
    expect((await context.request.post('/api/auth/login', { data: USERS.victor })).status()).toBe(200);
    await context.setOffline(false);
    const dialog = editor.getByRole('dialog', { name: 'Sign in again' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(docEditor(page)).not.toContainText('Pending edits survive sign-in.');
    await snap(editor, 'collab-session-recovery');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    let profileWrites = 0;
    editor.on('request', (request) => {
      if (request.method() === 'PATCH' && request.url().endsWith('/api/auth/me')) profileWrites += 1;
    });
    await editor.getByRole('button', { name: `Account: ${USERS.maria.displayName}` }).click();
    await editor.getByText('Profile & password…', { exact: true }).click();
    const profile = editor.getByRole('dialog', { name: 'Profile', exact: true });
    await profile.getByLabel('Display name', { exact: true }).fill('Must not change Victor');
    await profile.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(profile).toContainText('Sign in to the original account before continuing.');
    expect(profileWrites).toBe(0);
    expect((await (await context.request.get('/api/auth/me')).json()).user.displayName).toBe(USERS.victor.displayName);
    await profile.getByRole('button', { name: 'Close', exact: true }).click();
    await editor.getByRole('link', { name: 'TitoDocs home', exact: true }).click();
    await expect(editor).toHaveURL(new URL('/', editor.url()).href);
    // Past the room-release delay, the draft must still be available for recovery.
    await editor.waitForTimeout(2500);
    expect(await editor.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(true);
    await editor.getByRole('alert').getByRole('button', { name: 'Sign in', exact: true }).click();
    await dialog.getByLabel('Password').fill('incorrect');
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Incorrect username or password');
    await dialog.getByLabel('Password').fill(USERS.maria.password);
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(docEditor(page)).toContainText('Pending edits survive sign-in.');
    await expect(editor.getByRole('link', { name: 'Session recovery', exact: true })).toBeVisible();
    await editor.goto(`/d/${doc.id}`);
    await waitForSync(editor);
    await expect.poll(() => editor.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(false);
    await editor.reload();
    await waitForSync(editor);
    await expect(docEditor(editor)).toContainText('Pending edits survive sign-in.');
  } finally {
    await context.close();
  }
});

test('keeps unsaved edits visible when access is revoked during session recovery', async ({ page, browser, baseURL }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Recovery after access loss' });
  await addMember(page, doc.id, 'victor', 'editor');
  const context = await browser.newContext({ baseURL });
  try {
    expect((await context.request.post('/api/auth/login', { data: USERS.victor })).status()).toBe(200);
    const editor = await context.newPage();
    await editor.goto(`/d/${doc.id}`);
    await waitForSync(editor);
    await context.setOffline(true);
    await docEditor(editor).click();
    await editor.keyboard.type('Keep this private draft.');
    await expect(docEditor(editor)).toContainText('Keep this private draft.');
    expect((await context.request.post('/api/auth/logout')).status()).toBe(200);
    const sharing = await page.request.get(`/api/files/${doc.id}/sharing`);
    const member = (await sharing.json()).members.find((entry: { user: { username: string } }) => entry.user.username === 'victor');
    expect((await page.request.delete(`/api/files/${doc.id}/members/${member.user.id}`)).status()).toBe(200);
    await context.setOffline(false);
    const dialog = editor.getByRole('dialog', { name: 'Sign in again' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await dialog.getByLabel('Password').fill(USERS.victor.password);
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(editor.getByTestId('save-status')).toHaveText('No access');
    await expect(docEditor(editor)).toContainText('Keep this private draft.');
    await expect(docEditor(editor)).toHaveAttribute('contenteditable', 'false');
    expect(await editor.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(true);
  } finally {
    await context.close();
  }
});

test('two people edit the same document in real time', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Team notes' });
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);

  const dialog = await openShareDialog(page, 'Team notes');
  await dialog.getByRole('textbox', { name: 'Add people by username' }).fill(USERS.victor.username);
  await dialog.getByRole('combobox', { name: 'Role for new people' }).selectOption('editor');
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: `Role for ${USERS.victor.displayName}` })).toHaveValue('editor');
  await dialog.getByRole('button', { name: 'Done' }).click();

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await waitForSync(victor);

  await docEditor(page).click();
  await page.keyboard.type('Maria: the agenda is ready.');
  await expect.poll(() => docBlocks(victor)).toEqual(['Maria: the agenda is ready.']);

  await docEditor(victor).click();
  await victor.keyboard.press('ControlOrMeta+End');
  await victor.keyboard.press('Enter');
  await victor.keyboard.type('Victor: I will bring the slides.');
  await expect.poll(() => docBlocks(page)).toEqual(['Maria: the agenda is ready.', 'Victor: I will bring the slides.']);

  await expect(page.locator('.presence').getByTitle(USERS.victor.displayName)).toBeVisible();
  await expect(victor.locator('.presence').getByTitle(USERS.maria.displayName)).toBeVisible();
  await expect(docEditor(page).locator('.collaboration-carets__label')).toHaveText(USERS.victor.displayName);
  await snap(page, 'collab-maria');
  await snap(victor, 'collab-victor');
});

test('viewers can read a document but not change it', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Board minutes' });
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);
  await docEditor(page).click();
  await page.keyboard.type('Only the board edits these minutes.');
  await addMember(page, doc.id, 'victor', 'viewer');

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await expect(victor.getByTestId('save-status')).toHaveText('View only');
  await expect(victor.getByTestId('access-banner')).toHaveText('You can view this document, but not edit it or comment.');
  const editor = docEditor(victor);
  await expect.poll(() => docBlocks(victor)).toEqual(['Only the board edits these minutes.']);
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await expect(victor.getByRole('textbox', { name: 'File name' })).not.toBeEditable();
  await expect(victor.getByTestId('doc-toolbar').getByRole('button', { name: 'Undo' })).toHaveCount(0);

  // Viewers can still select (and copy) text.
  await editor.locator('p').click({ clickCount: 3 });
  await expect.poll(() => victor.evaluate(() => getSelection()?.toString())).toContain('Only the board edits these minutes.');
  await victor.keyboard.type('Sneaky edit');
  await expect.poll(() => docBlocks(victor)).toEqual(['Only the board edits these minutes.']);
  await snap(victor, 'collab-viewer');
});

test('commenters can comment without editing, and the owner sees it live', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Budget draft' });
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);
  await docEditor(page).click();
  await page.keyboard.type('Travel budget: 12,000 EUR');
  await addMember(page, doc.id, 'victor', 'commenter');

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await expect(victor.getByTestId('access-banner')).toHaveText('You can view and comment on this document, but not edit it.');
  await docEditor(victor).locator('p').click({ clickCount: 3 });
  const bubble = victor.getByTestId('text-bubble');
  await expect(bubble.getByRole('button', { name: 'Bold' })).toHaveCount(0);
  await bubble.getByTestId('bubble-comment').click();
  await victor.getByTestId('new-comment-input').fill('Can we lower this?');
  await victor.getByTestId('new-comment').getByRole('button', { name: 'Comment' }).click();
  await expect(victor.getByTestId('comment-thread')).toContainText('Can we lower this?');
  await expect.poll(() => docBlocks(victor)).toEqual(['Travel budget: 12,000 EUR']);

  const toggle = page.getByTestId('comments-toggle');
  await expect(toggle).toHaveAccessibleName('Comments (1 open)');
  // The panel opens by itself when the first comment arrives.
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('comment-thread')).toContainText(USERS.victor.displayName);
  await expect(page.getByTestId('comment-thread')).toContainText('Can we lower this?');
  await snap(page, 'collab-comment-from-commenter');
});

test('link sharing opens a document to everyone signed in, until it is turned off', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Open letter' });
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);
  await docEditor(page).click();
  await page.keyboard.type('Dear readers,');

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await expect(victor.getByRole('heading', { name: 'File not found' })).toBeVisible();

  let dialog = await openShareDialog(page, 'Open letter');
  await dialog.getByRole('combobox', { name: 'General access' }).selectOption('anyone');
  await expect(dialog.getByRole('combobox', { name: 'Link role' })).toHaveValue('view');
  await dialog.getByRole('combobox', { name: 'Link role' }).selectOption('edit');
  await expect(dialog.getByText('Anyone signed in to TitoDocs with the link can open it')).toBeVisible();
  await snap(page, 'share-dialog');
  await dialog.getByRole('button', { name: 'Done' }).click();

  await victor.reload();
  await waitForSync(victor);
  await docEditor(victor).click();
  await victor.keyboard.press('ControlOrMeta+End');
  await victor.keyboard.type(' thank you.');
  await expect.poll(() => docBlocks(page)).toEqual(['Dear readers, thank you.']);

  // Turning link sharing off takes effect at once for people who already have the document open.
  dialog = await openShareDialog(page, 'Open letter');
  await dialog.getByRole('combobox', { name: 'General access' }).selectOption('restricted');
  await expect(dialog.getByText('Only people with access can open it')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(victor.getByRole('heading', { name: 'File not found' })).toBeVisible();

  // Once it is back on, the document opens again in the same tab (and over the same connection).
  const response = await page.request.put(`/api/files/${doc.id}/sharing`, { data: { linkAccess: 'view' } });
  expect(response.status()).toBe(200);
  await victor.getByRole('link', { name: 'Go to TitoDocs home' }).click();
  // Let the closed document's room be released first.
  await victor.waitForTimeout(2_500);
  await victor.goBack();
  await waitForSync(victor);
  await expect.poll(() => docBlocks(victor)).toEqual(['Dear readers, thank you.']);
});

test('lowering someone to viewer stops their edits at once', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Press release' });
  await addMember(page, doc.id, 'victor', 'editor');
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await waitForSync(victor);
  await docEditor(victor).click();
  await victor.keyboard.type('Draft by Victor.');
  await expect.poll(() => docBlocks(page)).toEqual(['Draft by Victor.']);

  const dialog = await openShareDialog(page, 'Press release');
  await dialog.getByRole('combobox', { name: `Role for ${USERS.victor.displayName}` }).selectOption('viewer');
  await dialog.getByRole('button', { name: 'Done' }).click();

  await expect(victor.getByTestId('save-status')).toHaveText('View only');
  await expect(docEditor(victor)).toHaveAttribute('contenteditable', 'false');
  await docEditor(victor).click();
  await victor.keyboard.type(' More text.');
  await expect.poll(() => docBlocks(victor)).toEqual(['Draft by Victor.']);
  await expect.poll(() => docBlocks(page)).toEqual(['Draft by Victor.']);

  // Victor still follows Maria's edits live.
  await docEditor(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' Approved.');
  await expect.poll(() => docBlocks(victor)).toEqual(['Draft by Victor. Approved.']);
});
