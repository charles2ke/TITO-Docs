import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { Client, startTestServer, type TestServer } from './helpers.ts';

let server: TestServer;

before(async () => {
  server = await startTestServer(undefined, { trustProxy: true, maxUploadBytes: 1024 });
});

for (const outcome of ['revoke', 'disable', 'success', 'insert-error', 'cleanup-error'] as const) {
  it(`revalidates after the asynchronous write: ${outcome}`, { timeout: 5000 }, async (t) => {
    const client = await Client.register(server.url, `upload-write-${outcome}`);
    const userId = (await client.get('/api/auth/me')).data.user.id as string;
    const directory = join(server.dataDir, 'uploads');
    const filesBefore = (await fs.readdir(directory)).sort();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
    const originalOpen = fs.open;
    const originalUnlink = fs.unlink;
    let writtenPath: string | undefined;
    const cleanupError = new Error('forced upload cleanup failure');
    const cleanupLog = outcome === 'cleanup-error' ? t.mock.method(console, 'error', () => {}) : undefined;
    if (outcome === 'cleanup-error') {
      t.mock.method(fs, 'unlink', async () => { throw cleanupError; });
    }
    let written!: () => void;
    let resume!: () => void;
    const fileWritten = new Promise<void>((resolve) => { written = resolve; });
    const continueWrite = new Promise<void>((resolve) => { resume = resolve; });
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      const file = await originalOpen(...args);
      const originalWriteFile = file.writeFile.bind(file);
      t.mock.method(file, 'writeFile', async (...writeArgs: Parameters<typeof file.writeFile>) => {
        await originalWriteFile(...writeArgs);
        written();
        await continueWrite;
      });
      return file;
    });

    const response = client.request('POST', '/api/uploads', png, { 'content-type': 'image/png' });
    try {
      await fileWritten;
      const newFiles = (await fs.readdir(directory)).filter((name) => !filesBefore.includes(name));
      assert.equal(newFiles.length, 1);
      const name = newFiles[0];
      writtenPath = join(directory, name);
      assert.deepEqual(await fs.readFile(join(directory, name)), png);
      assert.equal((await client.get(`/uploads/${name}`)).status, 404);
      assert.equal(
        (server.db.prepare('SELECT COUNT(*) AS count FROM uploads WHERE owner_id = ?').get(userId) as { count: number }).count,
        0,
      );

      if (outcome === 'revoke' || outcome === 'cleanup-error') {
        server.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      } else if (outcome === 'disable') {
        server.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(Date.now(), userId);
      } else if (outcome === 'insert-error') {
        server.db.exec(`CREATE TEMP TRIGGER reject_upload_insert BEFORE INSERT ON uploads
          BEGIN SELECT RAISE(ABORT, 'forced upload insert failure'); END`);
      }
      resume();
      const result = await response;
      assert.equal(result.status, outcome === 'success' ? 201 : outcome === 'insert-error' ? 500 : 401);
      const rows = server.db.prepare('SELECT id, owner_id, mime, size FROM uploads WHERE owner_id = ?').all(userId);
      if (outcome === 'success') {
        assert.deepEqual(rows.map((row) => ({ ...row })), [{
          id: name.slice(0, -4), owner_id: userId, mime: 'image/png', size: png.length,
        }]);
        assert.equal(result.data.url, `/uploads/${name}`);
        const download = await client.get(result.data.url);
        assert.equal(download.status, 200);
        assert.deepEqual(Buffer.from(download.data), png);
        assert.deepEqual((await fs.readdir(directory)).sort(), [...filesBefore, name].sort());
      } else {
        assert.deepEqual(rows, []);
        if (outcome === 'cleanup-error') {
          assert.ok(cleanupLog?.mock.calls.some((call) => call.arguments[1] === cleanupError));
          assert.deepEqual((await fs.readdir(directory)).sort(), [...filesBefore, name].sort());
          const reader = await Client.register(server.url, 'upload-orphan-reader');
          assert.equal((await reader.get(`/uploads/${name}`)).status, 404);
        } else {
          assert.deepEqual((await fs.readdir(directory)).sort(), filesBefore);
        }
      }
    } finally {
      resume();
      await response;
      server.db.exec('DROP TRIGGER IF EXISTS reject_upload_insert');
      t.mock.restoreAll();
      if (outcome === 'cleanup-error' && writtenPath) await originalUnlink(writtenPath);
    }
  });
}

for (const failure of ['partial-write', 'collision'] as const) {
  it(`cleans up only files owned by the failed upload: ${failure}`, { timeout: 5000 }, async (t) => {
    const client = await Client.register(server.url, `upload-${failure}`);
    const userId = (await client.get('/api/auth/me')).data.user.id as string;
    const directory = join(server.dataDir, 'uploads');
    const filesBefore = (await fs.readdir(directory)).sort();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
    const existing = Buffer.from('pre-existing file');
    const writeError = new Error('forced partial upload write failure');
    const originalOpen = fs.open;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    let path: Parameters<typeof fs.open>[0] | undefined;
    t.mock.method(console, 'error', () => {});
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      path = args[0];
      handle = await originalOpen(...args);
      if (failure === 'collision') {
        await handle.writeFile(existing);
        await handle.close();
        return originalOpen(...args);
      }
      const originalWriteFile = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', async () => {
        await originalWriteFile(png.subarray(0, 4));
        assert.deepEqual(await fs.readFile(args[0]), png.subarray(0, 4));
        throw writeError;
      });
      return handle;
    });

    try {
      const response = await client.request('POST', '/api/uploads', png, { 'content-type': 'image/png' });
      assert.equal(response.status, 500);
      assert.ok(handle);
      assert.equal(handle.fd, -1);
      assert.equal(
        (server.db.prepare('SELECT COUNT(*) AS count FROM uploads WHERE owner_id = ?').get(userId) as { count: number }).count,
        0,
      );
      if (failure === 'collision') {
        assert.ok(path);
        assert.deepEqual(await fs.readFile(path), existing);
      } else {
        assert.deepEqual((await fs.readdir(directory)).sort(), filesBefore);
      }
    } finally {
      t.mock.restoreAll();
      await handle?.close();
      if (failure === 'collision' && path) await fs.unlink(path);
    }
  });
}

it('limits authenticated upload attempts per user and address before reading the body', async () => {
  const uploadsBefore = (server.db.prepare('SELECT COUNT(*) AS count FROM uploads').get() as { count: number }).count;
  const [first, second, third, fourth] = await Promise.all(
    ['upload-limit-one', 'upload-limit-two', 'upload-limit-three', 'upload-limit-four']
      .map((name) => Client.register(server.url, name)),
  );
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
  const address = '192.0.2.1';
  const upload = (client: Client, ip: string, body: Buffer = Buffer.alloc(0)) =>
    client.request('POST', '/api/uploads', body, { 'x-forwarded-for': ip, 'content-type': 'image/png' });
  const unauthenticated = new Client(server.url);
  assert.equal((await upload(unauthenticated, address)).status, 401);

  assert.equal((await upload(first, address, png)).status, 201);
  for (let i = 1; i < 60; i++) assert.equal((await upload(first, address)).status, 400);
  const userBlocked = await upload(first, '192.0.2.2', Buffer.alloc(2048));
  assert.equal(userBlocked.status, 429);
  assert.equal(userBlocked.data.error, 'Too many uploads. Try again later.');

  for (const client of [second, third]) {
    for (let i = 0; i < 60; i++) assert.equal((await upload(client, address)).status, 400);
  }
  const addressBlocked = await upload(fourth, address, Buffer.alloc(2048));
  assert.equal(addressBlocked.status, 429);
  assert.equal(addressBlocked.data.error, 'Too many uploads. Try again later.');
  assert.equal((await upload(fourth, '192.0.2.3', png)).status, 201);
  assert.equal((server.db.prepare('SELECT COUNT(*) AS count FROM uploads').get() as { count: number }).count, uploadsBefore + 2);
});

after(async () => {
  await server.stop();
});

it('rejects uploads when the session is revoked or the user is disabled during raw-body parsing', { timeout: 5000 }, async () => {
  const client = await Client.register(server.url, 'upload-body-delay');
  const userId = (await client.get('/api/auth/me')).data.user.id as string;
  const db = server.db;
  const session = db.prepare(
    'SELECT token_hash, user_id, created_at, expires_at FROM sessions WHERE user_id = ?',
  ).get(userId) as { token_hash: string; user_id: string; created_at: number; expires_at: number };
  const originalPrepare = db.prepare.bind(db);
  let observeInitialAuth: (() => void) | undefined;
  db.prepare = ((...args: Parameters<typeof db.prepare>) => {
    const statement = originalPrepare(...args);
    if (args[0] !== 'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?') return statement;
    const originalGet = statement.get.bind(statement);
    statement.get = ((...params: Parameters<typeof statement.get>) => {
      const row = originalGet(...params);
      const observed = observeInitialAuth;
      observeInitialAuth = undefined;
      observed?.();
      return row;
    }) as typeof statement.get;
    return statement;
  }) as typeof db.prepare;

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );

  try {
    for (const invalidation of ['revoke', 'disable'] as const) {
      db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(userId);
      db.prepare(
        'INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      ).run(session.token_hash, session.user_id, session.created_at, session.expires_at);

      const initialAuth = new Promise<void>((resolve) => { observeInitialAuth = resolve; });
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest(`${server.url}/api/uploads`, {
          method: 'POST',
          headers: {
            cookie: client.cookie,
            'content-type': 'image/png',
            'content-length': String(png.length),
          },
        }, (incoming) => {
          let body = '';
          incoming.setEncoding('utf8');
          incoming.on('data', (chunk: string) => { body += chunk; });
          incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body }));
        });
        request.on('error', reject);
        request.write(png.subarray(0, 1));
        void initialAuth.then(() => {
          if (invalidation === 'revoke') {
            db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.token_hash);
          } else {
            db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(Date.now(), userId);
          }
          request.end(png.subarray(1));
        });
      });

      const result = await response;
      assert.equal(result.status, 401, result.body);
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS count FROM uploads WHERE owner_id = ?').get(userId) as { count: number }).count,
        0,
      );
    }
  } finally {
    observeInitialAuth = undefined;
    db.prepare = originalPrepare;
    db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(userId);
    db.prepare(
      'INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(session.token_hash, session.user_id, session.created_at, session.expires_at);
  }
});
