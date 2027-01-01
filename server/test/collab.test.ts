import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { commentsUpdateAllowed } from '../comments.ts';
import { resetPassword } from '../reset-password.ts';
import { CODE_FIELD, THREADS_FIELD, commentsDocName } from '../../shared/types.ts';
import { Client, connect, startTestServer, waitFor, type TestServer } from './helpers.ts';

let server: TestServer;
let alice: Client;
let bob: Client;

before(async () => {
  server = await startTestServer();
  alice = await Client.register(server.url, 'alice');
  bob = await Client.register(server.url, 'bob');
});

after(async () => {
  await server.stop();
});

const newFile = async (type: string, title?: string) => (await alice.post('/api/files', { type, title })).data.file;

/** Who is connected to a document on the server, and with which access. */
const connections = (name: string): Record<string, 'read' | 'write'> =>
  Object.fromEntries(
    (server.collab.hocuspocus.documents.get(name)?.getConnections() ?? []).map((connection) => [
      connection.context.user.username,
      connection.readOnly ? 'read' : 'write',
    ]),
  );

const serverText = (name: string) => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, server.collab.getState(name)!);
  return copy.getText(CODE_FIELD).toString();
};

/** Records the server's replies to a client's updates: whether each one was applied. */
const updateReplies = (provider: HocuspocusProvider) => {
  const replies: boolean[] = [];
  provider.on('message', ({ message }: { message: { readVarString(): string; readVarUint(): number } }) => {
    message.readVarString();
    if (message.readVarUint() === MessageType.SyncStatus) replies.push(message.readVarUint() === 1);
  });
  return replies;
};

/** Collects the types of the server's notifications to a client. */
const notices = (provider: HocuspocusProvider) => {
  const types: string[] = [];
  provider.on('stateless', ({ payload }: { payload: string }) => types.push(JSON.parse(payload).type));
  return types;
};

const userOf = async (client: Client): Promise<{ id: string; displayName: string }> => (await client.get('/api/auth/me')).data.user;

/** Starts a comment thread the way the app does. */
const postThread = (doc: Y.Doc, id: string, user: { id: string; displayName: string }, text: string) => {
  const thread = new Y.Map<unknown>();
  doc.transact(() => {
    thread.set('id', id);
    thread.set('author', { id: user.id, name: user.displayName, color: '#1c7ed6' });
    thread.set('text', text);
    thread.set('createdAt', Date.now());
    thread.set('resolved', false);
    thread.set('replies', new Y.Array());
    doc.getMap(THREADS_FIELD).set(id, thread);
  });
};

/** The comment threads the server has, as plain objects. */
const serverThreads = (name: string) => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, server.collab.getState(name)!);
  return copy.getMap(THREADS_FIELD).toJSON() as Record<string, { text: string; resolved: boolean; replies: { id: string; text: string }[] }>;
};

const memberId = (members: { user: { id: string; username: string } }[], username: string) =>
  members.find((member) => member.user.username === username)!.user.id;

/** Resolves with the HTTP status the server answered a WebSocket upgrade with. */
const upgradeStatus = (headers: Record<string, string>, query = '') =>
  new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(server.url.replace('http', 'ws') + '/collab' + query, { headers });
    socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    socket.on('open', () => {
      socket.close();
      resolve(101);
    });
    socket.on('error', reject);
  });

describe('collaboration', () => {
  it('refuses connections without a session or from another site', async () => {
    assert.equal(await upgradeStatus({}), 401);
    assert.equal(await upgradeStatus({ cookie: alice.cookie, origin: 'https://evil.example' }), 403);
    assert.equal(await upgradeStatus({ cookie: alice.cookie, origin: server.url }), 101);
    const aliceId = (await userOf(alice)).id;
    const bobId = (await userOf(bob)).id;
    assert.equal(await upgradeStatus({ cookie: alice.cookie, origin: server.url }, `?user=${aliceId}`), 101);
    assert.equal(await upgradeStatus({ cookie: bob.cookie, origin: server.url }, `?user=${aliceId}`), 401);
    assert.equal(await upgradeStatus({ cookie: bob.cookie, origin: server.url }, `?user=${bobId}`), 101);
  });

  it('syncs edits live, persists them and indexes their text for search', async () => {
    const file = await newFile('code', 'notes.md');
    await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'editor' });
    const a = connect(server, alice, file.id);
    const b = connect(server, bob, file.id);
    await Promise.all([a.synced, b.synced]);

    a.document.getText(CODE_FIELD).insert(0, 'hello zebra world');
    await waitFor(() => b.document.getText(CODE_FIELD).toString() === 'hello zebra world');
    a.destroy();
    b.destroy();

    await waitFor(async () => (await bob.get('/api/files?q=zebra')).data.files.length === 1, 10_000);
    const [result] = (await bob.get('/api/files?q=zebra')).data.files;
    assert.equal(result.id, file.id);
    assert.match(result.snippet, /zebra/);
    assert.equal(result.updatedByName, 'Alice');

    await server.stop({ keepData: true });
    server = await startTestServer(server.dataDir);
    alice.baseUrl = bob.baseUrl = server.url;
    const reloaded = connect(server, alice, file.id);
    await reloaded.synced;
    assert.equal(reloaded.document.getText(CODE_FIELD).toString(), 'hello zebra world');
    reloaded.destroy();
  });

  it('ignores edits from viewers and lets commenters write comments only', async () => {
    const file = await newFile('code');
    await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'commenter' });
    const a = connect(server, alice, file.id);
    const b = connect(server, bob, file.id);
    const bComments = connect(server, bob, commentsDocName(file.id));
    const aComments = connect(server, alice, commentsDocName(file.id));
    await Promise.all([a.synced, b.synced, aComments.synced, bComments.synced]);
    assert.equal(b.provider.authorizedScope, 'readonly');
    assert.equal(bComments.provider.authorizedScope, 'read-write');

    b.document.getText(CODE_FIELD).insert(0, 'vandalism');
    postThread(bComments.document, 't1', await userOf(bob), 'Looks good');
    await waitFor(() => aComments.document.getMap<Y.Map<unknown>>(THREADS_FIELD).get('t1')?.get('text') === 'Looks good');
    a.document.getText(CODE_FIELD).insert(0, 'legit');
    await waitFor(() => b.document.getText(CODE_FIELD).toString().includes('legit'));
    assert.equal(a.document.getText(CODE_FIELD).toString(), 'legit');
    const serverCopy = new Y.Doc();
    Y.applyUpdate(serverCopy, server.collab.getState(file.id)!);
    assert.equal(serverCopy.getText(CODE_FIELD).toString(), 'legit');

    for (const connection of [a, b, aComments, bComments]) connection.destroy();
  });

  it('enforces the comment rules on the server', async () => {
    const file = await newFile('doc');
    await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'commenter' });
    const [aliceUser, bobUser] = await Promise.all([userOf(alice), userOf(bob)]);
    const name = commentsDocName(file.id);
    const aComments = connect(server, alice, name);
    await aComments.synced;
    postThread(aComments.document, 'mine', aliceUser, 'Alice wrote this');
    await waitFor(() => serverThreads(name).mine?.text === 'Alice wrote this');

    /** Makes a change as Bob, from a fresh connection, and resolves with whether the server applied it. */
    const asBob = async (change: (threads: Y.Map<Y.Map<unknown>>) => void): Promise<boolean> => {
      const connection = connect(server, bob, name);
      await connection.synced;
      const replies = updateReplies(connection.provider);
      change(connection.document.getMap(THREADS_FIELD));
      await waitFor(() => replies.length > 0);
      // Refused changes leave Bob's access as it was.
      assert.equal(connections(name).bob, 'write');
      connection.destroy();
      await waitFor(() => !connections(name).bob);
      return replies.every(Boolean);
    };
    const reply = (author: { id: string; displayName: string }, id: string, text: string) => ({
      id,
      author: { id: author.id, name: author.displayName, color: '#1c7ed6' },
      text,
      createdAt: 1,
    });
    const replies = (threads: Y.Map<Y.Map<unknown>>) => threads.get('mine')!.get('replies') as Y.Array<ReturnType<typeof reply>>;

    // Bob can't change or delete Alice's comment, or post as her.
    assert.equal(await asBob((threads) => threads.get('mine')!.set('text', 'Bob changed this')), false);
    assert.equal(await asBob((threads) => threads.delete('mine')), false);
    assert.equal(await asBob((threads) => postThread(threads.doc!, 'forged', aliceUser, 'Not really Alice')), false);
    assert.equal(await asBob((threads) => postThread(threads.doc!, '__proto__', aliceUser, 'Not really Alice')), false);
    const storedAfterProtoAttempt = new Y.Doc();
    Y.applyUpdate(storedAfterProtoAttempt, server.collab.getState(name)!);
    assert.equal(storedAfterProtoAttempt.getMap(THREADS_FIELD).has('__proto__'), false);
    storedAfterProtoAttempt.destroy();
    assert.equal(await asBob((threads) => replies(threads).push([reply(aliceUser, 'r0', 'Not really Alice')])), false);
    assert.equal(
      await asBob((threads) => {
        const thread = new Y.Map<unknown>();
        const duplicateReplies = new Y.Array<ReturnType<typeof reply>>();
        thread.set('id', 'duplicate');
        thread.set('author', { id: bobUser.id, name: bobUser.displayName, color: '#1c7ed6' });
        thread.set('text', 'Bob wrote this');
        thread.set('createdAt', Date.now());
        thread.set('resolved', false);
        duplicateReplies.push([reply(aliceUser, 'same-id', 'Forged'), reply(bobUser, 'same-id', 'Bob')]);
        thread.set('replies', duplicateReplies);
        threads.set('duplicate', thread);
      }),
      false,
    );
    assert.equal(
      await asBob((threads) => {
        const thread = new Y.Map<unknown>();
        const malformedReplies = new Y.Array<unknown>();
        thread.set('id', 'malformed');
        thread.set('author', { id: bobUser.id, name: bobUser.displayName, color: '#1c7ed6' });
        thread.set('text', 'Bob wrote this');
        thread.set('createdAt', Date.now());
        thread.set('resolved', false);
        malformedReplies.push([{ id: 'incomplete', author: { id: bobUser.id }, text: 'Missing fields', createdAt: 1 }]);
        thread.set('replies', malformedReplies);
        threads.set('malformed', thread);
      }),
      false,
    );
    assert.equal(await asBob((threads) => (replies(threads) as Y.Array<unknown>).push([null])), false);
    assert.equal(
      await asBob((threads) => (threads as Y.Map<unknown>).set('mine', threads.get('mine')!.toJSON())),
      false,
    );
    assert.equal(serverThreads(name).mine?.text, 'Alice wrote this');
    assert.equal(serverThreads(name).forged, undefined);
    assert.equal(serverThreads(name).duplicate, undefined);
    assert.equal(serverThreads(name).malformed, undefined);

    // He can reply, edit his own reply, start threads and resolve them.
    assert.equal(await asBob((threads) => replies(threads).push([reply(bobUser, 'r1', 'Bob replies')])), true);
    assert.equal(
      await asBob((threads) =>
        threads.doc!.transact(() => {
          replies(threads).delete(0);
          replies(threads).insert(0, [reply(bobUser, 'r1', 'Bob edited his reply')]);
        }),
      ),
      true,
    );
    assert.equal(await asBob((threads) => postThread(threads.doc!, 'his', bobUser, 'Bob wrote this')), true);
    assert.equal(await asBob((threads) => threads.get('mine')!.set('resolved', true)), true);
    assert.deepEqual(serverThreads(name).mine?.replies.map((item) => item.text), ['Bob edited his reply']);
    assert.equal(serverThreads(name).mine?.resolved, true);

    // Alice moderates (she can edit the file), so she can delete Bob's comments, but not edit them.
    const aliceReplies = updateReplies(aComments.provider);
    aComments.document.getMap<Y.Map<unknown>>(THREADS_FIELD).get('his')!.set('text', 'Alice changed this');
    await waitFor(() => aliceReplies.includes(false));
    assert.equal(serverThreads(name).his?.text, 'Bob wrote this');
    aComments.destroy();

    const moderator = connect(server, alice, name);
    await moderator.synced;
    const threads = moderator.document.getMap<Y.Map<unknown>>(THREADS_FIELD);
    moderator.document.transact(() => {
      threads.delete('his');
      (threads.get('mine')!.get('replies') as Y.Array<unknown>).delete(0);
    });
    await waitFor(() => serverThreads(name).his === undefined && serverThreads(name).mine?.replies.length === 0);
    moderator.destroy();
  });

  it('refuses comment changes that would apply to edits the server does not have yet', async () => {
    const aliceUser = { id: 'alice-id', displayName: 'Alice' };
    const doc = new Y.Doc();
    postThread(doc, 'a1', aliceUser, 'First');
    // An update with no new content, only deletes of Alice's next edits.
    const future = new Y.Doc();
    Y.applyUpdate(future, Y.encodeStateAsUpdate(doc));
    future.clientID = doc.clientID;
    postThread(future, 'a2', aliceUser, 'Second');
    future.getMap(THREADS_FIELD).delete('a2');
    const deletesOnly = Y.encodeStateAsUpdate(future, Y.encodeStateVector(future));
    assert.equal(commentsUpdateAllowed(doc, deletesOnly, 'bob-id', false), false);

    // Alice's own next comment is still fine.
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(doc));
    next.clientID = doc.clientID;
    const vector = Y.encodeStateVector(doc);
    postThread(next, 'a2', aliceUser, 'Second');
    assert.equal(commentsUpdateAllowed(doc, Y.encodeStateAsUpdate(next, vector), 'alice-id', false), true);
  });

  it('checks every pre-existing duplicate reply before authorizing an edit', () => {
    const makeReply = (id: string, authorId: string, text: string) => ({
      id,
      author: { id: authorId, name: authorId, color: '#1c7ed6' },
      text,
      createdAt: 1,
    });
    const document = new Y.Doc();
    const thread = new Y.Map<unknown>();
    const replies = new Y.Array<ReturnType<typeof makeReply>>();
    thread.set('id', 'mine');
    thread.set('author', { id: 'alice-id', name: 'Alice', color: '#1c7ed6' });
    thread.set('text', 'Alice wrote this');
    thread.set('createdAt', 1);
    thread.set('resolved', false);
    replies.push([makeReply('duplicate', 'alice-id', 'Alice reply'), makeReply('duplicate', 'bob-id', 'Bob reply')]);
    thread.set('replies', replies);
    document.getMap(THREADS_FIELD).set('mine', thread);
    assert.equal(
      commentsUpdateAllowed(document, Y.encodeStateAsUpdate(document, Y.encodeStateVector(document)), 'bob-id', false),
      false,
    );

    const changed = new Y.Doc();
    Y.applyUpdate(changed, Y.encodeStateAsUpdate(document));
    const changedReplies = changed
      .getMap<Y.Map<unknown>>(THREADS_FIELD)
      .get('mine')!
      .get('replies') as Y.Array<ReturnType<typeof makeReply>>;
    changed.transact(() => {
      changedReplies.delete(0);
      changedReplies.insert(0, [makeReply('duplicate', 'alice-id', 'Forged Alice reply')]);
    });
    const update = Y.encodeStateAsUpdate(changed, Y.encodeStateVector(document));
    assert.equal(commentsUpdateAllowed(document, update, 'bob-id', false), false);
    document.destroy();
    changed.destroy();
  });

  it('denies documents the user cannot access', async () => {
    const file = await newFile('doc');
    const b = connect(server, bob, file.id);
    await assert.rejects(b.synced);
    b.destroy();
    const unknown = connect(server, bob, 'does-not-exist');
    await assert.rejects(unknown.synced);
    unknown.destroy();
  });

  it('notifies connected clients about renames and deletion', async () => {
    const file = await newFile('doc', 'Before');
    const a = connect(server, alice, file.id);
    await a.synced;
    const messages: { type: string; file?: { title: string } }[] = [];
    a.provider.on('stateless', ({ payload }: { payload: string }) => messages.push(JSON.parse(payload)));

    await alice.patch(`/api/files/${file.id}`, { title: 'After' });
    await waitFor(() => messages.some((message) => message.type === 'meta' && message.file?.title === 'After'));
    await alice.post(`/api/files/${file.id}/trash`);
    await waitFor(() => messages.some((message) => message.type === 'access'));
    a.destroy();
  });

  it('applies role changes to open connections at once', async () => {
    const file = await newFile('code');
    const { data } = await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'viewer' });
    const bobId = memberId(data.members, 'bob');
    const a = connect(server, alice, file.id);
    const b = connect(server, bob, file.id);
    await Promise.all([a.synced, b.synced]);
    const replies = updateReplies(b.provider);
    const bobNotices = notices(b.provider);
    assert.deepEqual(connections(file.id), { alice: 'write', bob: 'read' });

    await alice.patch(`/api/files/${file.id}/members/${bobId}`, { role: 'editor' });
    assert.deepEqual(connections(file.id), { alice: 'write', bob: 'write' });
    await waitFor(() => bobNotices.includes('access'));
    b.document.getText(CODE_FIELD).insert(0, 'bob ');
    await waitFor(() => a.document.getText(CODE_FIELD).toString() === 'bob ');

    await alice.patch(`/api/files/${file.id}/members/${bobId}`, { role: 'viewer' });
    assert.deepEqual(connections(file.id), { alice: 'write', bob: 'read' });
    b.document.getText(CODE_FIELD).insert(0, 'ignored ');
    await waitFor(() => replies.includes(false));
    // Still connected: Bob keeps receiving edits.
    a.document.getText(CODE_FIELD).insert(4, 'and alice');
    await waitFor(() => b.document.getText(CODE_FIELD).toString().endsWith('and alice'));
    assert.equal(serverText(file.id), 'bob and alice');

    a.destroy();
    b.destroy();
  });

  it('applies access changes made while someone is connecting', async () => {
    // Holds up loading documents, so that access can change between authentication and the connection being set up.
    let release = () => {};
    let loading = false;
    const gate = {
      async afterLoadDocument() {
        loading = true;
        await new Promise<void>((resolve) => (release = resolve));
        loading = false;
      },
    };
    server.collab.hocuspocus.configuration.extensions.push(gate);
    try {
      const file = await newFile('code');
      const { data } = await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'viewer' });
      const bobId = memberId(data.members, 'bob');

      const promoted = connect(server, bob, file.id);
      const promotedNotices = notices(promoted.provider);
      await waitFor(() => loading);
      await alice.patch(`/api/files/${file.id}/members/${bobId}`, { role: 'editor' });
      release();
      await promoted.synced;
      await waitFor(() => promotedNotices.includes('access'));
      assert.deepEqual(connections(file.id), { bob: 'write' });
      promoted.destroy();
      await waitFor(() => !server.collab.hocuspocus.documents.get(file.id));

      const removed = connect(server, bob, file.id);
      const bobNotices = notices(removed.provider);
      await waitFor(() => loading);
      await alice.delete(`/api/files/${file.id}/members/${bobId}`);
      release();
      await waitFor(() => bobNotices.includes('access'));
      await waitFor(() => !connections(file.id).bob);
      removed.destroy();
    } finally {
      server.collab.hocuspocus.configuration.extensions.splice(server.collab.hocuspocus.configuration.extensions.indexOf(gate), 1);
      release();
    }
  });

  it('disconnects people who lose access', async () => {
    const file = await newFile('doc');
    await alice.put(`/api/files/${file.id}/sharing`, { linkAccess: 'edit' });
    const a = connect(server, alice, file.id);
    const viaLink = connect(server, bob, file.id);
    const viaLinkComments = connect(server, bob, commentsDocName(file.id));
    await Promise.all([a.synced, viaLink.synced, viaLinkComments.synced]);
    const bobNotices = notices(viaLink.provider);

    await alice.put(`/api/files/${file.id}/sharing`, { linkAccess: 'none' });
    assert.deepEqual(connections(file.id), { alice: 'write' });
    assert.deepEqual(connections(commentsDocName(file.id)), {});
    await waitFor(() => bobNotices.includes('access') && !viaLink.provider.isAuthenticated);
    viaLink.destroy();
    viaLinkComments.destroy();

    const { data } = await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'commenter' });
    const member = connect(server, bob, file.id);
    await member.synced;
    assert.deepEqual(connections(file.id), { alice: 'write', bob: 'read' });
    await alice.delete(`/api/files/${file.id}/members/${memberId(data.members, 'bob')}`);
    assert.deepEqual(connections(file.id), { alice: 'write' });

    a.destroy();
    member.destroy();
  });

  it('disconnects the session socket on logout', async () => {
    const file = await newFile('code');
    const logoutDevice = new Client(server.url);
    await logoutDevice.post('/api/auth/login', { username: 'alice', password: 'correct horse battery' });
    const ownerConnection = connect(server, alice, file.id);
    const revokedConnection = connect(server, logoutDevice, file.id);
    await Promise.all([ownerConnection.synced, revokedConnection.synced]);
    assert.equal(server.collab.hocuspocus.documents.get(file.id)?.getConnections().length, 2);

    await logoutDevice.post('/api/auth/logout');
    await waitFor(() => server.collab.hocuspocus.documents.get(file.id)?.getConnections().length === 1);
    revokedConnection.document.getText(CODE_FIELD).insert(0, 'revoked');
    ownerConnection.document.getText(CODE_FIELD).insert(0, 'active');
    await waitFor(() => serverText(file.id) === 'active');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(revokedConnection.document.getText(CODE_FIELD).toString(), 'revoked');

    ownerConnection.destroy();
    revokedConnection.destroy();
  });

  it('disconnects other-session sockets when the password changes', async () => {
    const file = await newFile('code');
    const otherDevice = new Client(server.url);
    await otherDevice.post('/api/auth/login', { username: 'alice', password: 'correct horse battery' });
    const ownerConnection = connect(server, alice, file.id);
    const revokedConnection = connect(server, otherDevice, file.id);
    await Promise.all([ownerConnection.synced, revokedConnection.synced]);
    assert.equal(server.collab.hocuspocus.documents.get(file.id)?.getConnections().length, 2);

    const changed = await alice.post('/api/auth/password', {
      currentPassword: 'correct horse battery',
      newPassword: 'even better horse',
    });
    assert.equal(changed.status, 200);
    await waitFor(() => server.collab.hocuspocus.documents.get(file.id)?.getConnections().length === 1);
    revokedConnection.document.getText(CODE_FIELD).insert(0, 'revoked');
    ownerConnection.document.getText(CODE_FIELD).insert(0, 'active');
    await waitFor(() => serverText(file.id) === 'active');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(revokedConnection.document.getText(CODE_FIELD).toString(), 'revoked');

    ownerConnection.destroy();
    revokedConnection.destroy();
  });

  it('fails closed and logs when a heartbeat session query fails', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const file = await newFile('code');
    const connection = connect(server, alice, file.id);
    try {
      await connection.synced;
      const prepare = server.db.prepare.bind(server.db);
      const failure = new Error('SQLITE_IOERR');
      t.mock.method(server.db, 'prepare', (sql: string) => {
        if (sql === 'SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at >= ?') throw failure;
        return prepare(sql);
      });
      const log = t.mock.method(console, 'error', () => {});

      assert.doesNotThrow(() => t.mock.timers.tick(25_000));
      await waitFor(() => !connections(file.id).alice);
      assert.ok(log.mock.calls.some(({ arguments: args }) => {
        const entry = JSON.parse(args[0]);
        return entry.level === 'error' && entry.event === 'collab.session_check_failed' &&
          entry.error.message === failure.message;
      }));
      assert.equal((await new Client(server.url).get('/api/health')).status, 200);
    } finally {
      connection.destroy();
    }
  });

  it('rechecks sessions for another document on an upgraded socket before the heartbeat', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const victim = await Client.register(server.url, 'document-reset-victim');
    const first = (await victim.post('/api/files', { type: 'code' })).data.file;
    const second = (await victim.post('/api/files', { type: 'code' })).data.file;
    const connection = connect(server, victim, first.id);
    const document = new Y.Doc();
    let another: HocuspocusProvider | undefined;
    try {
      await connection.synced;
      const socket = connection.provider.configuration.websocketProvider;
      another = new HocuspocusProvider({ websocketProvider: socket, name: second.id, document });
      const synced = new Promise<void>((resolve) => another!.on('synced', () => resolve()));
      another.attach();
      await synced;
      assert.equal(connections(second.id)['document-reset-victim'], 'write');
      another.destroy();
      await waitFor(() => !connections(second.id)['document-reset-victim']);

      assert.ok(await resetPassword(server.db, 'document-reset-victim'));
      another = new HocuspocusProvider({ websocketProvider: socket, name: second.id, document });
      const refused = new Promise<string>((resolve) => {
        another!.on('authenticationFailed', ({ reason }: { reason: string }) => resolve(reason));
      });
      another.attach();
      assert.equal(await refused, 'unauthorized');
      assert.equal(connections(first.id)['document-reset-victim'], 'write');
      assert.equal(connections(second.id)['document-reset-victim'], undefined);
    } finally {
      another?.destroy();
      document.destroy();
      connection.destroy();
    }
  });

  it('disconnects collaboration sockets after an admin password reset', async () => {
    const victim = await Client.register(server.url, 'reset-victim');
    const file = (await victim.post('/api/files', { type: 'code' })).data.file;
    const connection = connect(server, victim, file.id);
    await connection.synced;
    assert.ok(await resetPassword(server.db, 'reset-victim'));

    await waitFor(() => !connections(file.id)['reset-victim'], 40_000);
    connection.destroy();
  });

  it('keeps trashed files open read-only to the owner only, until restored', async () => {
    const file = await newFile('code');
    await alice.post(`/api/files/${file.id}/members`, { username: 'bob', role: 'editor' });
    const a = connect(server, alice, file.id);
    const b = connect(server, bob, file.id);
    await Promise.all([a.synced, b.synced]);

    await alice.post(`/api/files/${file.id}/trash`);
    assert.deepEqual(connections(file.id), { alice: 'read' });
    await alice.post(`/api/files/${file.id}/restore`);
    assert.deepEqual(connections(file.id), { alice: 'write' });
    a.document.getText(CODE_FIELD).insert(0, 'restored');
    await waitFor(() => serverText(file.id) === 'restored');

    a.destroy();
    b.destroy();
  });

  it('applies workspace sharing and trashing to its pages', async () => {
    const workspace = await newFile('workspace');
    const page = (await alice.post('/api/files', { type: 'page', workspaceId: workspace.id })).data.file;
    const { data } = await alice.post(`/api/files/${workspace.id}/members`, { username: 'bob', role: 'editor' });
    const b = connect(server, bob, page.id);
    const bWorkspace = connect(server, bob, workspace.id);
    await Promise.all([b.synced, bWorkspace.synced]);
    assert.deepEqual(connections(page.id), { bob: 'write' });

    await alice.patch(`/api/files/${workspace.id}/members/${memberId(data.members, 'bob')}`, { role: 'viewer' });
    assert.deepEqual(connections(page.id), { bob: 'read' });
    await alice.post(`/api/files/${workspace.id}/trash`);
    assert.deepEqual(connections(page.id), {});
    assert.deepEqual(connections(workspace.id), {});

    b.destroy();
    bWorkspace.destroy();
  });

  it('keeps the pages and components of a trashed workspace read-only, even for the owner', async () => {
    const workspace = await newFile('workspace');
    const page = (await alice.post('/api/files', { type: 'page', workspaceId: workspace.id })).data.file;
    const component = (await alice.post('/api/files', { type: 'component', workspaceId: workspace.id })).data.file;
    const a = connect(server, alice, page.id);
    const aComponent = connect(server, alice, component.id);
    await Promise.all([a.synced, aComponent.synced]);
    assert.deepEqual(connections(page.id), { alice: 'write' });

    await alice.post(`/api/files/${workspace.id}/trash`);
    assert.deepEqual(connections(page.id), { alice: 'read' });
    assert.deepEqual(connections(component.id), { alice: 'read' });
    const reopened = connect(server, alice, page.id);
    await reopened.synced;
    assert.deepEqual(connections(page.id), { alice: 'read' });
    assert.equal((await alice.patch(`/api/files/${page.id}`, { title: 'Changed' })).status, 400);
    assert.equal((await alice.post(`/api/files/${page.id}/trash`)).status, 400);

    await alice.post(`/api/files/${workspace.id}/restore`);
    assert.deepEqual(connections(page.id), { alice: 'write' });
    assert.deepEqual(connections(component.id), { alice: 'write' });
    assert.equal((await alice.patch(`/api/files/${page.id}`, { title: 'Changed' })).status, 200);

    a.destroy();
    aComponent.destroy();
    reopened.destroy();
  });
});
