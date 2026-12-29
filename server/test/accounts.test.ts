import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import * as Y from 'yjs';
import { RICH_FIELD } from '../../shared/types.ts';
import type { Collab } from '../collab.ts';
import { MIGRATIONS, openDatabase } from '../db.ts';
import { authenticate, errorHandler } from '../http.ts';
import { adminRoutes } from '../routes/admin.ts';
import { hashToken } from '../security.ts';
import { Client, connect, startTestServer, type TestServer } from './helpers.ts';

/** Accepts any email and keeps it. */
function startSmtp(): { server: Server; next(): Promise<string> } {
  const received: string[] = [];
  const server = createServer((socket) => {
    let data: string | null = null;
    let buffer = '';
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== null) {
          if (line === '.') {
            received.push(data);
            server.emit('mail');
            data = null;
            socket.write('250 ok\r\n');
          } else data += `${line}\n`;
        } else if (/^DATA/i.test(line)) {
          data = '';
          socket.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  return {
    server,
    async next() {
      while (!received.length) await once(server, 'mail', { signal: AbortSignal.timeout(5000) });
      return received.shift()!;
    },
  };
}

const PASSWORD = 'correct horse battery';
const tokenIn = (mail: string) => {
  // Undo quoted-printable line breaks and escapes.
  const text = mail.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return /https:\/\/docs\.example\/reset-password#([\w-]+)/.exec(text)?.[1] ?? '';
};

const smtp = startSmtp();
let server: TestServer;

before(async () => {
  smtp.server.listen(0, '127.0.0.1');
  await once(smtp.server, 'listening');
  const { port } = smtp.server.address() as AddressInfo;
  server = await startTestServer(undefined, {
    mail: { smtpUrl: `smtp://127.0.0.1:${port}`, from: 'TitoDocs <docs@example.com>', publicUrl: 'https://docs.example' },
  });
});

after(async () => {
  await server.stop();
  smtp.server.close();
});

describe('password reset by email', () => {
  it('emails a single-use link that signs the account out everywhere', async () => {
    const amy = await Client.register(server.url, 'amy');
    assert.equal((await amy.put('/api/auth/email', { email: 'amy@example.com', password: 'wrong' })).status, 401);
    assert.equal((await amy.put('/api/auth/email', { email: 'not an email', password: PASSWORD })).status, 400);
    const saved = await amy.put('/api/auth/email', { email: 'amy@example.com', password: PASSWORD });
    assert.equal(saved.data.user.email, 'amy@example.com');

    const visitor = new Client(server.url);
    assert.equal((await visitor.post('/api/auth/forgot', { account: 'AMY@example.com' })).status, 200);
    const mail = await smtp.next();
    assert.match(mail, /^To: .*amy@example\.com/m);
    const token = tokenIn(mail);
    assert.ok(token, mail);
    assert.equal((await visitor.post('/api/auth/reset/check', { token })).data.username, 'amy');
    assert.equal((await visitor.post('/api/auth/reset', { token, password: 'short' })).status, 400);
    assert.equal((await visitor.post('/api/auth/reset', { token, password: 'brand new password' })).status, 200);

    assert.equal((await amy.get('/api/auth/me')).data.user, null);
    assert.equal((await visitor.post('/api/auth/reset', { token, password: 'another password' })).status, 400);
    assert.equal((await visitor.post('/api/auth/login', { username: 'amy', password: PASSWORD })).status, 401);
    assert.equal((await visitor.post('/api/auth/login', { username: 'amy', password: 'brand new password' })).status, 200);
  });

  it('gives the same answer for unknown accounts, and refuses expired and replaced links', async () => {
    const ben = await Client.register(server.url, 'ben');
    await ben.put('/api/auth/email', { email: 'ben@example.com', password: PASSWORD });
    const visitor = new Client(server.url);
    const unknown = await visitor.post('/api/auth/forgot', { account: 'nobody' });
    const known = await visitor.post('/api/auth/forgot', { account: 'ben' });
    assert.deepEqual(unknown, known);
    const first = tokenIn(await smtp.next());
    await visitor.post('/api/auth/forgot', { account: 'ben' });
    const second = tokenIn(await smtp.next());
    assert.equal((await visitor.post('/api/auth/reset/check', { token: first })).status, 400);
    assert.equal((await visitor.post('/api/auth/reset/check', { token: second })).status, 200);
    server.db.prepare('UPDATE password_resets SET expires_at = 1').run();
    assert.equal((await visitor.post('/api/auth/reset', { token: second, password: 'brand new password' })).status, 400);
    assert.equal((await ben.get('/api/auth/me')).data.user.username, 'ben');
  });
});

describe('admin', () => {
  it('rechecks the session and privileges after a delayed JSON body before admin actions', { timeout: 5000 }, async () => {
    const actor = await Client.register(server.url, 'body-delay-admin');
    const target = await Client.register(server.url, 'body-delay-target');
    const actorId = (await actor.get('/api/auth/me')).data.user.id as string;
    const targetId = (await target.get('/api/auth/me')).data.user.id as string;
    server.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(actorId);
    const session = server.db.prepare('SELECT token_hash FROM sessions WHERE user_id = ?').get(actorId) as {
      token_hash: string;
    };

    const db = server.db;
    const originalPrepare = db.prepare.bind(db);
    let observeSessionRead: (() => void) | undefined;
    db.prepare = ((...args: Parameters<typeof db.prepare>) => {
      const statement = originalPrepare(...args);
      if (args[0] !== 'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?') return statement;
      const originalGet = statement.get.bind(statement);
      statement.get = ((...params: Parameters<typeof statement.get>) => {
        const row = originalGet(...params);
        const observed = observeSessionRead;
        observeSessionRead = undefined;
        observed?.();
        return row;
      }) as typeof statement.get;
      return statement;
    }) as typeof db.prepare;

    try {
      for (const invalidation of ['revoke', 'demote', 'disable'] as const) {
        db.prepare('UPDATE users SET is_admin = 1, disabled_at = NULL WHERE id = ?').run(actorId);
        db.prepare(
          'INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
        ).run(session.token_hash, actorId, Date.now(), Date.now() + 60_000);

        const initialAuth = new Promise<void>((resolve) => { observeSessionRead = resolve; });
        const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
          const request = httpRequest(`${server.url}/api/admin/users/${targetId}/reset`, {
            method: 'POST',
            headers: {
              cookie: actor.cookie,
              'content-type': 'application/json',
              'content-length': '2',
            },
          }, (incoming) => {
            let body = '';
            incoming.setEncoding('utf8');
            incoming.on('data', (chunk: string) => { body += chunk; });
            incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body }));
          });
          request.on('error', reject);
          request.write('{');
          void initialAuth.then(() => {
            if (invalidation === 'revoke') {
              db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.token_hash);
            } else if (invalidation === 'demote') {
              db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(actorId);
            } else {
              db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(Date.now(), actorId);
            }
            request.end('}');
          });
        });

        const result = await response;
        assert.equal(result.status, invalidation === 'demote' ? 403 : 401);
        assert.equal(JSON.parse(result.body).token, undefined);
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS count FROM password_resets WHERE user_id = ?').get(targetId) as {
            count: number;
          }).count,
          0,
        );
      }
    } finally {
      observeSessionRead = undefined;
      db.prepare = originalPrepare;
    }
  });

  for (const invalidation of ['demote', 'disable'] as const) {
    it(`rejects a stale authenticated admin after ${invalidation} before body parsing`, { timeout: 5000 }, async () => {
      const db = new DatabaseSync(':memory:');
      for (const migration of MIGRATIONS) {
        if (typeof migration === 'string') db.exec(migration);
        else migration(db);
      }
      for (const id of ['actor', 'other-admin']) {
        db.prepare(
          `INSERT INTO users (id, username, display_name, password_hash, color, created_at, is_admin)
           VALUES (?, ?, ?, 'unused', '#000000', 1, 1)`,
        ).run(id, id, id);
        db.prepare(
          'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
        ).run(hashToken(id), id, Date.now(), Date.now() + 60_000);
      }

      let release!: () => void;
      let reached!: () => void;
      let authenticatedAdmin = false;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const waiting = new Promise<void>((resolve) => { reached = resolve; });
      const app = express();
      app.use(authenticate(db));
      app.use((req, _res, next) => {
        if (req.headers['x-hold-after-auth'] !== 'yes') return next();
        authenticatedAdmin = req.user?.id === 'actor' && !!req.user.is_admin && !req.user.disabled_at;
        reached();
        void gate.then(() => next());
      });
      app.use(express.json());
      app.use('/api/admin', adminRoutes(db, {
        closeSessions: () => undefined,
      } as unknown as Collab));
      app.use(errorHandler);
      const listener = app.listen(0, '127.0.0.1');
      let pending: ReturnType<Client['request']> | undefined;
      try {
        await once(listener, 'listening');
        const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
        const actor = new Client(url);
        actor.cookie = 'titodocs_session=actor';
        const other = new Client(url);
        other.cookie = 'titodocs_session=other-admin';
        const targetBefore = db.prepare('SELECT * FROM users WHERE id = ?').get('other-admin');

        pending = actor.request('PATCH', '/api/admin/users/other-admin',
          { admin: false, disabled: true }, { 'x-hold-after-auth': 'yes' });
        await waiting;
        assert.equal(authenticatedAdmin, true);
        const changed = await other.patch('/api/admin/users/actor',
          invalidation === 'demote' ? { admin: false } : { disabled: true });
        assert.equal(changed.status, 200);

        release();
        assert.equal((await pending).status, 403);
        assert.deepEqual(db.prepare('SELECT * FROM users WHERE id = ?').get('other-admin'), targetBefore);
      } finally {
        release();
        await pending?.catch(() => undefined);
        await new Promise<void>((resolve, reject) => {
          listener.close((error) => error ? reject(error) : resolve());
          listener.closeAllConnections();
        });
        db.close();
      }
    });
  }

  it('manages accounts', async () => {
    const root = await Client.register(server.url, 'root');
    const cat = await Client.register(server.url, 'cat');
    assert.equal((await root.get('/api/admin/users')).status, 403);
    await promisify(execFile)(process.execPath, ['server/make-admin.ts', 'root'], {
      env: { ...process.env, DATA_DIR: server.dataDir },
    });
    assert.equal((await root.get('/api/auth/me')).data.user.admin, true);
    assert.equal((await new Client(server.url).get('/api/admin/users')).status, 401);

    const { file } = (await cat.post('/api/files', { type: 'doc', title: 'Mine' })).data;
    const { file: rootComponent } = (await root.post('/api/files', { type: 'component', title: 'Root component' })).data;
    server.db
      .prepare(
        `INSERT INTO versions (id, file_id, name, auto, created_at, created_by, state)
         VALUES ('admin-storage-version', ?, NULL, 0, 1, NULL, ?)`,
      )
      .run(file.id, Buffer.from([1, 2]));
    server.db
      .prepare('INSERT INTO version_components (version_id, component_id, title, state) VALUES (?, ?, ?, ?)')
      .run('admin-storage-version', rootComponent.id, 'Snapshot', Buffer.from([3, 4, 5]));
    const list = (await root.get('/api/admin/users')).data.users;
    const catInfo = list.find((user: { username: string }) => user.username === 'cat');
    assert.equal(catInfo.files, 1);
    assert.equal(catInfo.storage, 5);
    assert.ok(!JSON.stringify(list).includes('scrypt'));
    const own = list.find((user: { username: string }) => user.username === 'root');
    assert.equal(own.storage, 0);
    assert.equal((await root.patch(`/api/admin/users/${own.id}`, { admin: false })).status, 400);

    // An admin's link leaves the current password alone until it's used.
    const { token } = (await root.post(`/api/admin/users/${catInfo.id}/reset`)).data;
    assert.equal((await cat.get('/api/auth/me')).data.user.username, 'cat');

    const live = connect(server, cat, file.id);
    await live.synced;
    const closed = new Promise<void>((resolve) => live.provider.on('disconnect', () => resolve()));
    assert.equal((await root.patch(`/api/admin/users/${catInfo.id}`, { disabled: true })).status, 200);
    await closed;
    live.destroy();
    assert.equal((await cat.get('/api/auth/me')).data.user, null);
    assert.equal((await cat.post('/api/auth/reset', { token, password: 'brand new password' })).status, 400);
    assert.equal((await cat.post('/api/auth/login', { username: 'cat', password: PASSWORD })).status, 403);
    assert.equal((await cat.post('/api/auth/login', { username: 'cat', password: 'wrong password' })).status, 401);
    await root.patch(`/api/admin/users/${catInfo.id}`, { disabled: false });
    assert.equal((await cat.post('/api/auth/login', { username: 'cat', password: PASSWORD })).status, 200);
  });

  it('rejects disabling or demoting the last enabled admin', async () => {
    const root = await Client.register(server.url, 'race-root');
    await promisify(execFile)(process.execPath, ['server/make-admin.ts', 'race-root'], {
      env: { ...process.env, DATA_DIR: server.dataDir },
    });
    assert.equal((await root.patch('/api/admin/users/not-a-user', { disabled: true })).status, 404);

    const rootInfo = (await root.get('/api/admin/users')).data.users.find(
      (user: { username: string }) => user.username === 'race-root',
    );
    assert.equal((await root.patch(`/api/admin/users/${rootInfo.id}`, { admin: false })).status, 400);
    assert.equal((await root.patch(`/api/admin/users/${rootInfo.id}`, { disabled: true })).status, 400);

    const cat = await Client.register(server.url, 'race-cat');
    const catInfo = (await root.get('/api/admin/users')).data.users.find(
      (user: { username: string }) => user.username === 'race-cat',
    );
    await promisify(execFile)(process.execPath, ['server/make-admin.ts', 'race-cat'], {
      env: { ...process.env, DATA_DIR: server.dataDir },
    });
    const countBefore = (server.db.prepare(
      'SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND disabled_at IS NULL',
    ).get() as { count: number }).count;
    const [disableResult, demoteResult] = await Promise.all([
      root.patch(`/api/admin/users/${catInfo.id}`, { disabled: true }),
      cat.patch(`/api/admin/users/${rootInfo.id}`, { admin: false }),
    ]);
    const statuses = [disableResult.status, demoteResult.status].sort();
    assert.equal(statuses.filter((status) => status === 200).length, 1);
    assert.ok(statuses.includes(401) || statuses.includes(403));
    const countAfter = (server.db.prepare(
      'SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND disabled_at IS NULL',
    ).get() as { count: number }).count;
    assert.ok(countAfter >= 1);
    assert.ok(countAfter < countBefore);
  });
});

describe('upgrading', () => {
  it('keeps accounts from before the admin screen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'titodocs-upgrade-'));
    const old = new DatabaseSync(join(dir, 'titodocs.db'));
    old.exec(MIGRATIONS[0] as string);
    old.exec(`
      PRAGMA user_version = 1;
      INSERT INTO users (id, username, display_name, password_hash, color, created_at) VALUES ('u', 'old', 'Old', 'x', '#000000', 1);
    `);
    old.close();
    const db = openDatabase(dir);
    assert.deepEqual({ ...db.prepare('SELECT username, email, is_admin, disabled_at FROM users').get() }, {
      username: 'old',
      email: null,
      is_admin: 0,
      disabled_at: null,
    });
    db.close();
    rmSync(dir, { recursive: true });
  });

  it('skips corrupt Yjs rows while continuing migration indexing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'titodocs-corrupt-migration-'));
    const db = new DatabaseSync(join(dir, 'titodocs.db'));
    db.exec(MIGRATIONS[0] as string);
    db.exec(MIGRATIONS[1] as string);
    db.exec(`PRAGMA user_version = 2`);
    db.prepare(
      'INSERT INTO users (id, username, display_name, password_hash, color, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('u', 'corrupt-test', 'Corrupt Test', 'x', '#000000', 1);
    db.prepare(
      'INSERT INTO files (id, type, title, owner_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('bad-page', 'page', 'Bad', 'u', 0, 1, 1);
    db.prepare(
      'INSERT INTO files (id, type, title, owner_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('good-page', 'page', 'Good', 'u', 0, 1, 1);
    db.prepare(
      'INSERT INTO files (id, type, title, owner_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('component', 'component', 'Component', 'u', 0, 1, 1);
    db.prepare(
      'INSERT INTO ydocs (name, file_id, state, updated_at) VALUES (?, ?, ?, ?)',
    ).run('bad-page', 'bad-page', Buffer.from([255]), 1);
    const valid = new Y.Doc();
    const embed = new Y.XmlElement('loopComponent');
    embed.setAttribute('id', 'component');
    valid.getXmlFragment(RICH_FIELD).insert(0, [embed]);
    db.prepare(
      'INSERT INTO ydocs (name, file_id, state, updated_at) VALUES (?, ?, ?, ?)',
    ).run('good-page', 'good-page', Buffer.from(Y.encodeStateAsUpdate(valid)), 1);
    valid.destroy();
    db.close();

    const migrated = openDatabase(dir);
    assert.equal((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3);
    assert.deepEqual({ ...migrated.prepare('SELECT page_id, component_id FROM page_components').get() }, {
      page_id: 'good-page', component_id: 'component',
    });
    migrated.close();
    rmSync(dir, { recursive: true });
  });
});
