import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import * as Y from 'yjs';
import { componentIds } from '../components.ts';
import { ITEMS_FIELD, RICH_FIELD } from '../../shared/types.ts';
import { hashToken } from '../security.ts';
import { Client, connect, startTestServer, waitFor, type TestServer } from './helpers.ts';

let server: TestServer;
let alice: Client;
let bob: Client;
let workspace: string;
let page: string;
let tasks: string;

const create = async (client: Client, body: object): Promise<string> => (await client.post('/api/files', body)).data.file.id;

const embed = async (client: Client, pageId: string, componentId: string) => {
  const connection = connect(server, client, pageId);
  await connection.synced;
  connection.document.transact(() => {
    const node = new Y.XmlElement('loopComponent');
    node.setAttribute('id', componentId);
    connection.document.getXmlFragment(RICH_FIELD).push([node]);
  });
  await waitFor(() => server.collab.getState(pageId)?.length === Y.encodeStateAsUpdate(connection.document).length);
  return connection;
};

const task = (text: string) => {
  const item = new Y.Map<unknown>();
  const votes = new Y.Map<{ id: string; name: string; color: string }>();
  votes.set('voter-secret-id', { id: 'voter-secret-id', name: 'Ada Lovelace', color: '#abcdef' });
  const upvotes = new Y.Map<{ id: string; name: string; color: string }>();
  upvotes.set('upvoter-secret-id', { id: 'upvoter-secret-id', name: 'Katherine Johnson', color: '#fedcba' });
  item.set('id', 'secret-item-id');
  item.set('text', new Y.Text(text));
  item.set('assignee', { id: 'person-id', name: 'Grace Hopper', color: '#123456' });
  item.set('votes', votes);
  item.set('upvotes', upvotes);
  return item;
};

const liveTasks = (id: string): string[] => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, server.collab.getState(id)!);
  return doc.getArray<Y.Map<unknown>>(ITEMS_FIELD).map((item) => String(item.get('text')));
};

const search = async (client: Client, query: string) => (await client.get(`/api/files?q=${encodeURIComponent(query)}`)).data.files;

before(async () => {
  server = await startTestServer();
  alice = await Client.register(server.url, 'alice');
  bob = await Client.register(server.url, 'bob');
  workspace = await create(alice, { type: 'workspace', title: 'Launch' });
  page = await create(alice, { type: 'page', workspaceId: workspace, title: 'Plan' });
  tasks = await create(alice, { type: 'component', componentType: 'tasks', workspaceId: workspace, title: 'To do' });
});

after(async () => {
  await server.stop();
});

describe('Loop components', () => {
  it('are found by search, with a page that shows them, and only by people who can open both', async () => {
    const component = connect(server, alice, tasks);
    await component.synced;
    component.document.getArray(ITEMS_FIELD).push([task('Book the zeppelin')]);
    await waitFor(async () => (await search(alice, 'zeppelin')).length === 0 && liveTasks(tasks).length === 1);
    const onPage = await embed(alice, page, tasks);
    await waitFor(async () => (await search(alice, 'zeppelin')).length === 1, 10_000);

    const [found] = await search(alice, 'zeppelin');
    assert.equal(found.id, tasks);
    assert.match(found.snippet, /Book the zeppelin/);
    assert.deepEqual(found.page, { id: page, type: 'page', title: 'Plan', workspaceId: workspace });
    assert.equal((await alice.get('/api/files?q=zeppelin&type=component')).data.files.length, 1);
    assert.equal((await alice.get('/api/files?q=zeppelin&type=doc')).data.files.length, 0);
    assert.equal((await search(alice, 'grace hopper')).length, 1);
    assert.equal((await search(alice, 'ada lovelace')).length, 1);
    assert.equal((await search(alice, 'katherine johnson')).length, 1);
    assert.deepEqual(await search(alice, 'secret-item-id'), []);
    assert.deepEqual(await search(alice, 'voter-secret-id'), []);
    assert.deepEqual(await search(alice, 'upvoter-secret-id'), []);
    assert.deepEqual(await search(alice, '#123456'), []);
    assert.deepEqual(await search(alice, '#abcdef'), []);
    assert.deepEqual(await search(alice, '#fedcba'), []);
    assert.deepEqual(await search(bob, 'zeppelin'), []);

    // Taken off its only page, a component no longer turns up.
    onPage.document.getXmlFragment(RICH_FIELD).delete(0, 1);
    await waitFor(async () => (await search(alice, 'zeppelin')).length === 0, 10_000);
    const node = new Y.XmlElement('loopComponent');
    node.setAttribute('id', tasks);
    onPage.document.getXmlFragment(RICH_FIELD).push([node]);
    await waitFor(async () => (await search(alice, 'zeppelin')).length === 1, 10_000);
    component.destroy();
    onPage.destroy();
  });

  it('are saved with the versions of a page and can be put back', async () => {
    const version = (await alice.post(`/api/files/${page}/versions`, { name: 'Before' })).data.version;
    const component = connect(server, alice, tasks);
    await component.synced;
    component.document.transact(() => {
      const items = component.document.getArray(ITEMS_FIELD);
      items.delete(0, 1);
      items.push([task('Something else')]);
    });
    await waitFor(() => liveTasks(tasks)[0] === 'Something else');

    const { components } = (await alice.get(`/api/files/${page}/versions/${version.id}/components`)).data;
    assert.deepEqual(components.map((entry: { id: string; type: string; title: string }) => [entry.id, entry.type, entry.title]), [[tasks, 'tasks', 'To do']]);
    const saved = new Y.Doc();
    Y.applyUpdate(saved, Buffer.from(components[0].state, 'base64'));
    assert.equal(String(saved.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0).get('text')), 'Book the zeppelin');

    const restored = await alice.post(`/api/files/${page}/versions/${version.id}/restore-components`);
    assert.deepEqual(restored.data, { restored: 1, skipped: 0 });
    // Open copies follow.
    await waitFor(() => String(component.document.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0)?.get('text')) === 'Book the zeppelin');
    component.destroy();
    assert.equal((await bob.get(`/api/files/${page}/versions/${version.id}/components`)).status, 404);
    assert.equal((await bob.post(`/api/files/${page}/versions/${version.id}/restore-components`)).status, 404);
  });

  it('applies type filtering before the search result limit', async () => {
    const boundaryPage = await create(alice, { type: 'page', workspaceId: workspace, title: 'Boundary page' });
    const boundaryComponent = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Boundary match',
    });
    const onPage = await embed(alice, boundaryPage, boundaryComponent);
    for (let i = 0; i < 101; i++) {
      await create(alice, { type: 'doc', workspaceId: workspace, title: `Boundary match ${i}` });
    }
    await waitFor(async () =>
      server.db.prepare('SELECT 1 FROM page_components WHERE page_id = ? AND component_id = ?')
        .get(boundaryPage, boundaryComponent) !== undefined,
    10_000);
    assert.equal((await alice.get('/api/files?q=Boundary&type=component')).data.files.length, 1);
    onPage.document.getXmlFragment(RICH_FIELD).delete(0, 1);
    await waitFor(async () =>
      (await alice.get('/api/files?q=Boundary&type=component')).data.files.length === 0,
    10_000);
    onPage.destroy();
  });

  it('rechecks the session before applying a component restore', async () => {
    const racePage = await create(alice, { type: 'page', workspaceId: workspace, title: 'Race restore page' });
    const raceTasks = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Race restore tasks',
    });
    await embed(alice, racePage, raceTasks);
    const version = (await alice.post(`/api/files/${racePage}/versions`, { name: 'Race restore' })).data.version;
    const liveBefore = connect(server, alice, raceTasks);
    await liveBefore.synced;
    liveBefore.document.getArray(ITEMS_FIELD).push([task('Keep this edit')]);
    await waitFor(() => liveTasks(raceTasks).length === 1);
    const versionsBefore = (await alice.get(`/api/files/${racePage}/versions`)).data.versions.length;

    const aliceToken = alice.cookie.match(/(?:^|;\s*)titodocs_session=([^;]+)/)?.[1];
    assert.ok(aliceToken);
    const aliceTokenHash = hashToken(decodeURIComponent(aliceToken));
    const aliceRow = server.db.prepare("SELECT id FROM users WHERE username = 'alice'").get() as { id: string };
    const expires = server.db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(aliceTokenHash) as { expires_at: number };

    const openDirect = server.collab.hocuspocus.openDirectConnection.bind(server.collab.hocuspocus);
    let release!: () => void;
    (server.collab.hocuspocus as any).openDirectConnection = async (...args: unknown[]) => {
      const connection = await (openDirect as any)(...args);
      const transact = connection.transact.bind(connection);
      connection.transact = async (callback: (document: any) => void) => {
        await new Promise<void>((resolve) => { release = resolve; });
        await transact(callback);
      };
      return connection;
    };
    try {
      const request = alice.post(`/api/files/${racePage}/versions/${version.id}/restore-components`);
      await waitFor(() => typeof release === 'function');
      server.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(aliceTokenHash);
      release();
      const response = await request;
      assert.equal(response.status, 401);
      assert.equal(liveTasks(raceTasks).length, 1);
      assert.equal(String(liveTasks(raceTasks)[0]), 'Keep this edit');
      assert.equal((await alice.get(`/api/files/${racePage}/versions`)).status, 401);
    } finally {
      (server.collab.hocuspocus as any).openDirectConnection = openDirect;
      server.db
        .prepare('INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(aliceTokenHash, aliceRow.id, Date.now(), expires.expires_at);
      alice.cookie = `titodocs_session=${aliceToken}`;
      liveBefore.destroy();
    }
    assert.equal((await alice.get(`/api/files/${racePage}/versions`)).data.versions.length, versionsBefore + 1);
  });

  it('rechecks page and component edit access before applying a restore', async () => {
    const pageWorkspace = await create(alice, { type: 'workspace', title: 'Page race workspace' });
    const componentWorkspace = await create(alice, { type: 'workspace', title: 'Component race workspace' });
    await alice.post(`/api/files/${pageWorkspace}/members`, { username: 'bob', role: 'editor' });
    await alice.post(`/api/files/${componentWorkspace}/members`, { username: 'bob', role: 'editor' });
    const racePage = await create(alice, { type: 'page', workspaceId: pageWorkspace, title: 'Shared race page' });
    const raceTasks = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: componentWorkspace,
      title: 'Shared race tasks',
    });
    await embed(alice, racePage, raceTasks);
    const version = (await bob.post(`/api/files/${racePage}/versions`, { name: 'Bob race restore' })).data.version;
    const liveRaceTasks = connect(server, alice, raceTasks);
    await liveRaceTasks.synced;
    liveRaceTasks.document.getArray(ITEMS_FIELD).push([task('Keep race edit')]);
    await waitFor(() => liveTasks(raceTasks).length === 1);

    const bobRow = server.db.prepare("SELECT id FROM users WHERE username = 'bob'").get() as { id: string };
    const openDirect = server.collab.hocuspocus.openDirectConnection.bind(server.collab.hocuspocus);
    let release!: () => void;
    (server.collab.hocuspocus as any).openDirectConnection = async (...args: unknown[]) => {
      const connection = await (openDirect as any)(...args);
      const transact = connection.transact.bind(connection);
      connection.transact = async (callback: (document: any) => void) => {
        await new Promise<void>((resolve) => { release = resolve; });
        await transact(callback);
      };
      return connection;
    };
    try {
      const pageRequest = bob.post(`/api/files/${racePage}/versions/${version.id}/restore-components`);
      await waitFor(() => typeof release === 'function');
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('viewer', pageWorkspace, bobRow.id);
      release();
      const pageResponse = await pageRequest;
      assert.equal(pageResponse.status, 403);

      release = undefined as unknown as () => void;
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('editor', pageWorkspace, bobRow.id);
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('editor', componentWorkspace, bobRow.id);
      const componentRequest = bob.post(`/api/files/${racePage}/versions/${version.id}/restore-components`);
      await waitFor(() => typeof release === 'function');
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('viewer', componentWorkspace, bobRow.id);
      release();
      const componentResponse = await componentRequest;
      assert.equal(componentResponse.status, 403);
      assert.equal(pageResponse.status, 403);
      assert.equal(componentResponse.status, 403);
      assert.equal(liveTasks(raceTasks).length, 1);
      assert.equal(String(liveTasks(raceTasks)[0]), 'Keep race edit');
    } finally {
      (server.collab.hocuspocus as any).openDirectConnection = openDirect;
      liveRaceTasks.destroy();
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('editor', pageWorkspace, bobRow.id);
      server.db
        .prepare('UPDATE file_members SET role = ? WHERE file_id = ? AND user_id = ?')
        .run('editor', componentWorkspace, bobRow.id);
    }
  });

  it('save and restore components that were empty and unopened', async () => {
    const blankPage = await create(alice, { type: 'page', workspaceId: workspace, title: 'Blank page' });
    const blank = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Blank tasks',
    });
    const onPage = await embed(alice, blankPage, blank);
    const version = (await alice.post(`/api/files/${blankPage}/versions`, { name: 'Empty' })).data.version;
    const { components } = (await alice.get(`/api/files/${blankPage}/versions/${version.id}/components`)).data;
    assert.deepEqual(components.map((entry: { id: string }) => entry.id), [blank]);

    const component = connect(server, alice, blank);
    await component.synced;
    component.document.getArray(ITEMS_FIELD).push([task('Added later')]);
    await waitFor(() => liveTasks(blank).length === 1);
    assert.deepEqual((await alice.post(`/api/files/${blankPage}/versions/${version.id}/restore-components`)).data, {
      restored: 1,
      skipped: 0,
    });
    await waitFor(() => component.document.getArray(ITEMS_FIELD).length === 0);
    component.destroy();
    onPage.destroy();
  });

  it('backs up a historical component when restoring it after it leaves the page', async () => {
    const historicalPage = await create(alice, { type: 'page', workspaceId: workspace, title: 'Historical page' });
    const historicalTasks = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Historical tasks',
    });
    const onPage = await embed(alice, historicalPage, historicalTasks);
    const component = connect(server, alice, historicalTasks);
    await component.synced;
    component.document.getArray(ITEMS_FIELD).push([task('Before')]);
    await waitFor(() => liveTasks(historicalTasks)[0] === 'Before');

    const version = (await alice.post(`/api/files/${historicalPage}/versions`, { name: 'Historical before' })).data.version;
    onPage.document.getXmlFragment(RICH_FIELD).delete(0, 1);
    await waitFor(async () => {
      const found = await search(alice, 'Before');
      return found.length === 0;
    });
    component.document.getArray(ITEMS_FIELD).push([task('After')]);
    await waitFor(() => liveTasks(historicalTasks).includes('After'));

    assert.deepEqual(
      (await alice.post(`/api/files/${historicalPage}/versions/${version.id}/restore-components`)).data,
      { restored: 1, skipped: 0 },
    );
    const backup = (await alice.get(`/api/files/${historicalPage}/versions`)).data.versions.find(
      (entry: { name: string | null }) => entry.name === 'Before restoring components',
    );
    assert.ok(backup);
    const backupComponents = (await alice.get(`/api/files/${historicalPage}/versions/${backup.id}/components`)).data.components;
    assert.deepEqual(backupComponents.map((entry: { id: string }) => entry.id), [historicalTasks]);
    const saved = new Y.Doc();
    Y.applyUpdate(saved, Buffer.from(backupComponents[0].state, 'base64'));
    assert.equal(
      String(saved.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(saved.getArray(ITEMS_FIELD).length - 1)?.get('text')),
      'After',
    );
    component.destroy();
    onPage.destroy();
  });

  it('backs up current page components absent from the version being restored', async () => {
    const currentPage = await create(alice, { type: 'page', workspaceId: workspace, title: 'Current page' });
    const componentA = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Component A',
    });
    const componentB = await create(alice, {
      type: 'component',
      componentType: 'tasks',
      workspaceId: workspace,
      title: 'Component B',
    });
    const onPage = await embed(alice, currentPage, componentA);
    const tasksA = connect(server, alice, componentA);
    await tasksA.synced;
    tasksA.document.getArray(ITEMS_FIELD).push([task('A before')]);
    await waitFor(() => liveTasks(componentA)[0] === 'A before');

    const version = (await alice.post(`/api/files/${currentPage}/versions`, { name: 'Only A' })).data.version;
    const savedVersion = new Y.Doc();
    Y.applyUpdate(savedVersion, Buffer.from((await alice.get(`/api/files/${currentPage}/versions/${version.id}`)).data));
    assert.deepEqual(componentIds(savedVersion), [componentA]);
    savedVersion.destroy();
    onPage.document.transact(() => {
      const node = new Y.XmlElement('loopComponent');
      node.setAttribute('id', componentB);
      onPage.document.getXmlFragment(RICH_FIELD).push([node]);
    });
    await waitFor(() => {
      const state = server.collab.getState(currentPage);
      if (!state) return false;
      const livePage = new Y.Doc();
      Y.applyUpdate(livePage, state);
      const containsB = componentIds(livePage).includes(componentB);
      livePage.destroy();
      return containsB;
    });
    const tasksB = connect(server, alice, componentB);
    await tasksB.synced;
    tasksB.document.getArray(ITEMS_FIELD).push([task('B current')]);
    await waitFor(() => liveTasks(componentB)[0] === 'B current');
    tasksA.document.getArray(ITEMS_FIELD).push([task('A current')]);
    await waitFor(() => liveTasks(componentA).includes('A current'));

    assert.deepEqual(
      (await alice.post(`/api/files/${currentPage}/versions/${version.id}/restore-components`)).data,
      { restored: 1, skipped: 0 },
    );
    await waitFor(() => liveTasks(componentA)[0] === 'A before');
    assert.equal(liveTasks(componentB)[0], 'B current');
    const backup = (await alice.get(`/api/files/${currentPage}/versions`)).data.versions.find(
      (entry: { name: string | null }) => entry.name === 'Before restoring components',
    );
    assert.ok(backup);
    const backupPage = new Y.Doc();
    Y.applyUpdate(backupPage, Buffer.from((await alice.get(`/api/files/${currentPage}/versions/${backup.id}`)).data));
    assert.deepEqual(componentIds(backupPage).sort(), [componentA, componentB].sort());
    const backupComponents = (await alice.get(`/api/files/${currentPage}/versions/${backup.id}/components`)).data.components;
    assert.deepEqual(backupComponents.map((entry: { id: string }) => entry.id).sort(), [componentA, componentB].sort());
    const savedB = new Y.Doc();
    Y.applyUpdate(savedB, Buffer.from(backupComponents.find((entry: { id: string }) => entry.id === componentB).state, 'base64'));
    assert.equal(String(savedB.getArray<Y.Map<unknown>>(ITEMS_FIELD).get(0).get('text')), 'B current');

    savedB.destroy();
    backupPage.destroy();
    tasksA.destroy();
    tasksB.destroy();
    onPage.destroy();
  });

  it('keep private components private in the history of a shared page', async () => {
    const secret = await create(alice, { type: 'component', componentType: 'tasks', title: 'Private' });
    const component = connect(server, alice, secret);
    await component.synced;
    component.document.getArray(ITEMS_FIELD).push([task('Hidden')]);
    await waitFor(() => liveTasks(secret).length === 1);
    const onPage = await embed(alice, page, secret);
    const version = (await alice.post(`/api/files/${page}/versions`, { name: 'With private' })).data.version;
    await alice.post(`/api/files/${workspace}/members`, { username: 'bob', role: 'editor' });

    const path = `/api/files/${page}/versions/${version.id}`;
    const ids = async (client: Client) => (await client.get(`${path}/components`)).data.components.map((entry: { id: string }) => entry.id);
    assert.deepEqual((await ids(alice)).sort(), [secret, tasks].sort());
    assert.deepEqual(await ids(bob), [tasks]);
    assert.deepEqual((await bob.post(`${path}/restore-components`)).data, { restored: 1, skipped: 0 });
    const backup = (await alice.get(`/api/files/${page}/versions`)).data.versions.find(
      (entry: { name: string | null }) => entry.name === 'Before restoring components',
    );
    assert.ok(backup);
    assert.deepEqual(
      (await alice.get(`/api/files/${page}/versions/${backup.id}/components`)).data.components
        .map((entry: { id: string }) => entry.id).sort(),
      [secret, tasks].sort(),
    );
    assert.deepEqual(
      (await bob.get(`/api/files/${page}/versions/${backup.id}/components`)).data.components
        .map((entry: { id: string }) => entry.id),
      [tasks],
    );
    assert.deepEqual(await search(bob, 'Hidden'), []);

    // Someone who may only look at a component cannot roll it back.
    await alice.post(`/api/files/${secret}/members`, { username: 'bob', role: 'viewer' });
    assert.deepEqual(await ids(bob), [tasks]);
    assert.deepEqual((await bob.post(`${path}/restore-components`)).data, { restored: 1, skipped: 1 });
    component.destroy();
    onPage.destroy();
  });

  it('save a version of their page when they change', async () => {
    const other = await create(alice, { type: 'page', workspaceId: workspace, title: 'Other' });
    const onPage = await embed(alice, other, tasks);
    await waitFor(() => server.db.prepare('SELECT 1 FROM page_components WHERE page_id = ?').get(other) !== undefined, 10_000);
    server.db.prepare('UPDATE versions SET created_at = created_at - 3600000 WHERE file_id = ?').run(other);
    const component = connect(server, alice, tasks);
    await component.synced;
    component.document.getArray(ITEMS_FIELD).push([task('Later')]);
    const count = async () => (await alice.get(`/api/files/${other}/versions`)).data.versions.length;
    await waitFor(async () => (await count()) === 2, 10_000);
    component.destroy();
    onPage.destroy();
  });
});
