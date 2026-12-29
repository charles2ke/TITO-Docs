import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, it } from 'node:test';
import { Client, startTestServer, type TestServer } from './helpers.ts';

let server: TestServer;

before(async () => {
  server = await startTestServer(undefined, { trustProxy: true, maxUploadBytes: 1024 });
});

it('limits authenticated upload attempts per user and address before reading the body', async () => {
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
  assert.equal((server.db.prepare('SELECT COUNT(*) AS count FROM uploads').get() as { count: number }).count, 2);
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
