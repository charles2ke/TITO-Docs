import { authFile, expect, snap, test, USERS } from './fixtures.ts';

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('sends visitors to sign in and lets them create an account', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    await page.getByRole('link', { name: 'Create an account' }).click();
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
    await page.getByLabel('Username').fill(`nia${Date.now().toString(36)}`);
    await page.getByLabel('Display name').fill('Nia Newcomer');
    await page.getByLabel('Password').fill('a-long-password');
    await snap(page, 'auth-register');
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.getByRole('heading', { name: 'Start something new' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Account: Nia Newcomer' })).toBeVisible();
    await expect(page.getByText('Nothing here yet')).toBeVisible();
    await snap(page, 'home-empty');
  });

  test('rejects a wrong password, then signs in and out', async ({ page }) => {
    const victor = USERS.victor;
    await page.goto('/login');
    await page.getByLabel('Username').fill(victor.username);
    await page.getByLabel('Password').fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Incorrect username or password.');
    await snap(page, 'auth-wrong-password');

    await page.getByLabel('Password').fill(victor.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    const account = page.getByRole('button', { name: `Account: ${victor.displayName}` });
    await expect(account).toBeVisible();

    await account.click();
    await page.getByTestId('sign-out').click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
  });

  test('returns to the requested file after signing in', async ({ page, playwright, baseURL }) => {
    const owner = await playwright.request.newContext({ baseURL, storageState: authFile('maria') });
    const response = await owner.post('/api/files', { data: { type: 'doc', title: 'Deep link' } });
    const { file } = await response.json();
    await owner.dispose();

    await page.goto(`/d/${file.id}`);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(`/d/${file.id}`)}`);
    await page.getByLabel('Username').fill(USERS.maria.username);
    await page.getByLabel('Password').fill(USERS.maria.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(`/d/${file.id}`);
    await expect(page.getByRole('textbox', { name: 'File name' })).toHaveValue('Deep link');
  });
});

test('an admin resets a password with a link, and disables an account', async ({ browser, baseURL }) => {
  const signedOut = { storageState: { cookies: [], origins: [] } };
  const username = `pat${Date.now().toString(36)}`;
  const theirs = await (await browser.newContext(signedOut)).newPage();
  const registered = await theirs.request.post('/api/auth/register', {
    data: { username, password: 'forgotten-password', displayName: 'Pat Forgetful' },
  });
  expect(registered.status()).toBe(201);
  await theirs.goto('/');
  await theirs.getByRole('button', { name: 'Account: Pat Forgetful' }).click();
  await expect(theirs.getByRole('menuitem', { name: 'Admin' })).toHaveCount(0);

  const admin = await (await browser.newContext(signedOut)).newPage();
  await admin.goto('/login');
  await admin.getByLabel('Username').fill('ada');
  await admin.getByLabel('Password').fill('admin-pass-123');
  await admin.getByRole('button', { name: 'Sign in' }).click();
  await admin.getByRole('button', { name: 'Account: Ada Admin' }).click();
  await admin.getByRole('menuitem', { name: 'Admin' }).click();
  const row = admin.getByTestId(`admin-user-${username}`);
  await expect(row).toContainText('Active');
  await snap(admin, 'admin-users');
  await admin.route('**/api/auth/config', (route) =>
    route.fulfill({
      json: { allowRegistration: true, emailReset: false, publicUrl: 'https://docs.example' },
    }),
  );
  await row.getByRole('button', { name: 'Reset link' }).click();
  const link = await admin.getByLabel('Link', { exact: true }).inputValue();
  expect(link).toMatch(/^https:\/\/docs\.example\/reset-password#/);
  await snap(admin, 'admin-reset-link');
  await admin.getByRole('button', { name: 'Close' }).click();

  await theirs.goto('/forgot-password');
  await expect(theirs.getByText('Ask its admin for a link')).toBeVisible();
  const reset = new URL(link);
  await theirs.goto(`${baseURL}${reset.pathname}${reset.hash}`);
  await expect(theirs.getByLabel('Username')).toHaveValue(username);
  await theirs.getByLabel(/New password/).fill('a-new-password');
  await snap(theirs, 'auth-reset-password');
  await theirs.getByRole('button', { name: 'Change password' }).click();
  await expect(theirs).toHaveURL(/\/login$/);
  await expect(theirs.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  const signIn = async (password: string) => {
    await theirs.goto('/login');
    await theirs.getByLabel('Username').fill(username);
    await theirs.getByLabel('Password').fill(password);
    await theirs.getByRole('button', { name: 'Sign in' }).click();
  };
  await signIn('forgotten-password');
  await expect(theirs.getByRole('alert')).toHaveText('Incorrect username or password.');
  await signIn('a-new-password');
  await expect(theirs.getByRole('button', { name: 'Account: Pat Forgetful' })).toBeVisible();

  await row.getByRole('button', { name: 'Disable' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Disable' }).click();
  await expect(row).toContainText('Disabled');
  await signIn('a-new-password');
  await expect(theirs.getByRole('alert')).toContainText('This account is disabled');
  await Promise.all([admin.context().close(), theirs.context().close()]);
});
