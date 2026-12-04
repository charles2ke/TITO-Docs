// Takes the README's screenshots (docs/screenshots/*.png). Run it with `npm run screenshots`.
// The shots are taken in order, as Maria, so the home page at the end lists the files made for the others.
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { addMember, authFile, createFile, docEditor, expect, test, waitForSync } from './fixtures.ts';

test.describe.configure({ mode: 'serial' });

async function shoot(page: Page, name: string): Promise<void> {
  // No focus rings or hover effects in the picture.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await page.screenshot({ path: fileURLToPath(new URL(`../docs/screenshots/${name}.png`, import.meta.url)) });
}

/** Pastes HTML into a rich-text editor, as if copied from a web page. */
async function pasteHtml(editor: Locator, html: string): Promise<void> {
  await editor.click();
  await editor.evaluate((element, content) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', content);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, html);
}

/** The date `days` from today (YYYY-MM-DD), so that due dates are never overdue. */
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** The document from the first shot, which the home page shows at the top of its list. */
let launchPlanId = '';

test.beforeAll(async ({ playwright }, testInfo) => {
  // Sign-up gives everyone a random color. Fixed ones keep the screenshots the same from run to run.
  for (const [name, color] of [
    ['maria', '#8e24aa'],
    ['victor', '#e8710a'],
  ] as const) {
    const request = await playwright.request.newContext({ baseURL: testInfo.project.use.baseURL, storageState: authFile(name) });
    const response = await request.patch('/api/auth/me', { data: { color } });
    expect(response.status(), await response.text()).toBe(200);
    await request.dispose();
  }
});

test('document', async ({ page, openAs }) => {
  const doc = await createFile(page, { type: 'doc', title: 'Product launch plan' });
  launchPlanId = doc.id;
  await addMember(page, doc.id, 'victor', 'editor');
  expect((await page.request.post(`/api/files/${doc.id}/star`)).status()).toBe(200);
  await page.goto(`/d/${doc.id}`);
  await waitForSync(page);
  // With the outline open as well, the page would not fit beside the comments.
  await page.getByRole('button', { name: 'Close outline' }).click();
  const editor = docEditor(page);
  await pasteHtml(
    editor,
    `<h1>Product launch plan</h1>
    <p>We launch <strong>TitoDocs 2.0</strong> on <mark>June 3</mark>. This plan covers the milestones, the budget and who does what. Read the <a href="https://example.com/brief">creative brief</a> before our next meeting.</p>
    <h2>Milestones</h2>
    <ul data-type="taskList">
      <li data-type="taskItem" data-checked="true"><p>Freeze features by May 10</p></li>
      <li data-type="taskItem" data-checked="true"><p>Finish the public beta</p></li>
      <li data-type="taskItem" data-checked="false"><p>Publish the launch blog post</p></li>
    </ul>
    <h2>Budget</h2>
    <table><tbody>
      <tr><th><p>Item</p></th><th><p>Owner</p></th><th><p>Cost</p></th></tr>
      <tr><td><p>Online ads</p></td><td><p>Maria</p></td><td><p>$4,000</p></td></tr>
      <tr><td><p>Launch party</p></td><td><p>Victor</p></td><td><p>$2,500</p></td></tr>
    </tbody></table>`,
  );
  await expect(editor.locator('table')).toBeVisible();

  const victor = await openAs('victor');
  await victor.goto(`/d/${doc.id}`);
  await waitForSync(victor);

  // Maria asks about the date, and Victor answers.
  await editor.locator('mark').evaluate((mark) => {
    const range = document.createRange();
    range.selectNodeContents(mark);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await page.getByTestId('bubble-comment').click();
  await page.getByTestId('new-comment-input').fill('Is the venue confirmed for this date?');
  await page.getByTestId('new-comment').getByRole('button', { name: 'Comment' }).click();
  const thread = victor.getByTestId('comment-thread');
  await thread.click();
  await thread.getByTestId('reply-input').fill('Yes, they confirmed it this morning.');
  await thread.getByRole('button', { name: 'Reply' }).click();
  await expect(page.getByTestId('comment-thread')).toContainText('Yes, they confirmed it this morning.');

  await docEditor(victor).locator('p', { hasText: 'Publish the launch blog post' }).click();
  await victor.keyboard.press('End');
  await expect(editor.locator('.collaboration-carets__label')).toHaveText('Victor Chen');
  await expect(page.locator('.presence').getByTitle('Victor Chen')).toBeVisible();
  await page.locator('.doc-scroll').evaluate((element) => element.scrollTo(0, 0));
  await shoot(page, 'document');
});

test('code', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  // Opening the files puts them in tabs.
  for (const title of ['index.html', 'styles.css', 'orders.py']) {
    const file = await createFile(page, { type: 'code', title });
    await page.goto(`/code/${file.id}`);
    await waitForSync(page);
  }
  await page.getByTestId('code-editor').locator('.cm-content').click();
  await page.keyboard.insertText(`"""Add up this month's orders by region."""

import csv
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Order:
    region: str
    quantity: int
    price: float


def read_orders(path: Path) -> list[Order]:
    with path.open(newline="", encoding="utf-8") as file:
        return [
            Order(row["region"], int(row["quantity"]), float(row["price"]))
            for row in csv.DictReader(file)
        ]


def main() -> None:
    totals: dict[str, float] = defaultdict(float)
    for order in read_orders(Path("orders.csv")):
        totals[order.region] += order.quantity * order.price
    for region, total in sorted(totals.items(), key=lambda item: -item[1]):
        print(f"{region:<12} {total:>10,.2f}")


if __name__ == "__main__":
    main()
`);
  await page.keyboard.press('ControlOrMeta+Home');
  await page.getByTestId('tool-minimap').click();
  await expect(page.getByTestId('status-language')).toHaveText('Python');
  await expect(page.getByTestId('save-status')).toHaveText('Saved');
  await shoot(page, 'code');
});

test('workspace', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Workspace/ }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Welcome');
  const workspaceId = new URL(page.url()).pathname.split('/')[2]!;
  expect((await page.request.patch(`/api/files/${workspaceId}`, { data: { title: 'Launch team' } })).status()).toBe(200);
  const week = await createFile(page, { type: 'page', workspaceId, title: 'Launch week', icon: '🎯' });
  await createFile(page, { type: 'page', workspaceId, parentId: week.id, title: 'Press kit', icon: '📣' });
  await createFile(page, { type: 'page', workspaceId, title: 'Team offsite', icon: '🏕️' });
  await page.goto(`/w/${workspaceId}/${week.id}`);
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Launch week');

  const paper = page.getByTestId('page-paper');
  await paper.locator('.tiptap').click();
  await page.keyboard.type('Everything we need to do before launch day. Pick a task, and vote for where we celebrate.');
  await page.keyboard.press('Enter');
  await page.getByTestId('insert-menu').click();
  await page.getByTestId('insert-tasks').click();
  const tasks = paper.locator('[data-testid="loop-card"][data-component-type="tasks"]');
  await expect(tasks.getByRole('textbox', { name: 'Task' })).toBeFocused();
  const plan = [
    { task: 'Send the press release', person: 'mar', due: 1, done: true },
    { task: 'Record the demo video', person: 'vic', due: 3, done: false },
    { task: 'Book the party venue', person: 'mar', due: 5, done: false },
  ];
  for (const [index, { task }] of plan.entries()) {
    if (index) await page.keyboard.press('Enter');
    await page.keyboard.type(task);
  }
  for (const [index, { person, due, done }] of plan.entries()) {
    const row = tasks.locator('.task-row').nth(index);
    if (done) await row.getByRole('checkbox', { name: 'Done' }).check();
    await row.hover();
    await row.getByRole('button', { name: 'Assign', exact: true }).click();
    const search = row.getByRole('searchbox', { name: 'Search people' });
    await search.fill(person);
    await search.press('Enter');
    await expect(row.getByRole('button', { name: /^Assigned to / })).toBeVisible();
    await row.getByLabel('Due date').fill(inDays(due));
  }

  await paper.locator('.page-end').click();
  await page.getByTestId('insert-menu').click();
  await page.getByTestId('insert-voting').click();
  const voting = paper.locator('[data-testid="loop-card"][data-component-type="voting"]');
  const options = voting.getByRole('textbox', { name: 'Option' });
  await expect(options.first()).toBeFocused();
  await page.keyboard.type('Rooftop terrace');
  await options.nth(1).click();
  await page.keyboard.type('Bowling alley');
  await voting.getByRole('button', { name: 'Add an option' }).click();
  await page.keyboard.type('Picnic in the park');
  await voting.locator('.vote-row').first().getByRole('button', { name: /^Vote/ }).click();
  await expect(voting).toContainText('1 vote from 1 person');
  // Voting selected the card, which draws an outline around it.
  await paper.locator('.tiptap p', { hasText: 'Everything we need' }).click();
  await expect(voting).not.toHaveClass(/\bis-selected\b/);
  await shoot(page, 'workspace');
});

test('home', async ({ page, openAs }) => {
  const victor = await openAs('victor');
  const ideas = await createFile(victor, { type: 'doc', title: 'Team offsite ideas' });
  await addMember(victor, ideas.id, 'maria', 'editor');
  await page.goto(`/d/${ideas.id}`);
  await waitForSync(page);
  // Recent lists the files by when Maria last opened them.
  await page.goto(`/d/${launchPlanId}`);
  await waitForSync(page);
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Team offsite ideas' })).toBeVisible();
  await shoot(page, 'home');
});
