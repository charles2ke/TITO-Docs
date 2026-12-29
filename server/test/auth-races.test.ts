import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import express from 'express';
import type { Collab } from '../collab.ts';
import { loadConfig } from '../config.ts';
import { MIGRATIONS } from '../db.ts';
import { authenticate, errorHandler } from '../http.ts';
import { completePasswordReset, createPasswordReset, endUserSessions } from '../password-reset.ts';
import { authRoutes } from '../routes/auth.ts';
import { hashToken } from '../security.ts';
import { Client } from './helpers.ts';

async function fixture(pause: 'verify' | 'hash') {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATIONS[0] as string);
  db.exec(MIGRATIONS[1] as string);
  db.prepare('INSERT INTO users (id, username, display_name, password_hash, color, created_at, email) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('user', 'user', 'User', 'old-hash', '#000000', 1, 'old@example.com');
  const addSession = (token: string) => db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(hashToken(token), 'user', Date.now(), Date.now() + 60_000);
  addSession('original');
  addSession('other');

  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const credentials = {
    async verifyPassword() {
      if (pause === 'verify') { reached(); await gate; }
      return true;
    },
    async hashPassword() {
      if (pause === 'hash') { reached(); await gate; }
      return 'new-hash';
    },
  };
  const closed: string[][] = [];
  const collab = { closeSessions: (sessions: string[]) => closed.push(sessions) } as unknown as Collab;
  const app = express();
  app.use(express.json(), authenticate(db));
  app.use('/api/auth', authRoutes(db, loadConfig({ mail: undefined }), collab, credentials));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  client.cookie = 'titodocs_session=original';
  return {
    db, client, waiting, release, addSession, closed,
    async close() {
      release();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      db.close();
    },
  };
}

for (const endpoint of ['email', 'password'] as const) {
  it(`rejects a stale ${endpoint} update after the verified password changes`, async () => {
    const f = await fixture('verify');
    try {
      const request = endpoint === 'email'
        ? f.client.put('/api/auth/email', { email: 'new@example.com', password: 'old password' })
        : f.client.post('/api/auth/password', { currentPassword: 'old password', newPassword: 'new password' });
      await f.waiting;
      f.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run('changed-hash', 'user');
      createPasswordReset(f.db, 'user', 60_000);
      f.release();
      assert.equal((await request).status, 401);
      assert.deepEqual({ ...f.db.prepare('SELECT password_hash, email FROM users WHERE id = ?').get('user') },
        { password_hash: 'changed-hash', email: 'old@example.com' });
      assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 1);
      assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number }).count, 2);
      assert.deepEqual(f.closed, []);
    } finally {
      await f.close();
    }
  });
}

for (const invalidation of ['logout', 'expiry', 'disable'] as const) {
  it(`rejects a password update when the session is invalidated by ${invalidation} during hashing`, async () => {
    const f = await fixture('hash');
    try {
      const request = f.client.post('/api/auth/password', { currentPassword: 'old password', newPassword: 'new password' });
      await f.waiting;
      if (invalidation === 'logout') f.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken('original'));
      if (invalidation === 'expiry') f.db.prepare('UPDATE sessions SET expires_at = 1 WHERE token_hash = ?').run(hashToken('original'));
      if (invalidation === 'disable') f.db.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').run('user');
      createPasswordReset(f.db, 'user', 60_000);
      f.release();
      assert.equal((await request).status, 401);
      assert.equal((f.db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user') as { password_hash: string }).password_hash, 'old-hash');
      assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 1);
      assert.ok(f.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(hashToken('other')));
      assert.deepEqual(f.closed, []);
    } finally {
      await f.close();
    }
  });
}

it('rejects an email update when its session is revoked during verification', async () => {
  const f = await fixture('verify');
  try {
    const request = f.client.put('/api/auth/email', { email: 'new@example.com', password: 'old password' });
    await f.waiting;
    f.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken('original'));
    createPasswordReset(f.db, 'user', 60_000);
    f.release();
    assert.equal((await request).status, 401);
    assert.equal((f.db.prepare('SELECT email FROM users WHERE id = ?').get('user') as { email: string }).email, 'old@example.com');
    assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 1);
  } finally {
    await f.close();
  }
});

it('rejects a password update if the password changes during hashing even when its session remains valid', async () => {
  const f = await fixture('hash');
  try {
    const request = f.client.post('/api/auth/password', { currentPassword: 'old password', newPassword: 'new password' });
    await f.waiting;
    f.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run('changed-hash', 'user');
    createPasswordReset(f.db, 'user', 60_000);
    f.release();
    assert.equal((await request).status, 401);
    assert.equal((f.db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user') as { password_hash: string }).password_hash, 'changed-hash');
    assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 1);
    assert.ok(f.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(hashToken('other')));
    assert.deepEqual(f.closed, []);
  } finally {
    await f.close();
  }
});

it('keeps the active session and closes only other sessions after a successful password update', async () => {
  const f = await fixture('hash');
  try {
    createPasswordReset(f.db, 'user', 60_000);
    const request = f.client.post('/api/auth/password', { currentPassword: 'old password', newPassword: 'new password' });
    await f.waiting;
    f.release();
    assert.equal((await request).status, 200);
    assert.equal((f.db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user') as { password_hash: string }).password_hash, 'new-hash');
    assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 0);
    assert.ok(f.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(hashToken('original')));
    assert.equal(f.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(hashToken('other')), undefined);
    assert.deepEqual(f.closed, [[hashToken('other')]]);
  } finally {
    await f.close();
  }
});

it('does not overwrite a completed reset or revoke newer sessions while password hashing is pending', async () => {
  const f = await fixture('hash');
  try {
    const request = f.client.post('/api/auth/password', { currentPassword: 'old password', newPassword: 'new password' });
    await f.waiting;
    const token = createPasswordReset(f.db, 'user', 60_000);
    assert.ok(await completePasswordReset(f.db, token, 'reset password'));
    endUserSessions(f.db, 'user');
    const resetHash = (f.db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user') as { password_hash: string }).password_hash;
    f.addSession('new-session');
    createPasswordReset(f.db, 'user', 60_000);
    f.release();
    assert.equal((await request).status, 401);
    assert.equal((f.db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user') as { password_hash: string }).password_hash, resetHash);
    assert.ok(f.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(hashToken('new-session')));
    assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM password_resets').get() as { count: number }).count, 1);
    assert.deepEqual(f.closed, []);
  } finally {
    await f.close();
  }
});
