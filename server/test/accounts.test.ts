import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { MIGRATIONS, openDatabase } from '../db.ts';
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
});
