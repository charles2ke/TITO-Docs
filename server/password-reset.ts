import { transaction, type DB } from './db.ts';
import { getUserById, type UserRow } from './models.ts';
import { hashPassword, hashToken, newSessionToken } from './security.ts';

/** Makes a single-use token for choosing a new password. It replaces any earlier one for the account. */
export function createPasswordReset(db: DB, userId: string, lifetimeMs: number): string {
  const token = newSessionToken();
  const now = Date.now();
  transaction(db, () => {
    db.prepare('DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?').run(userId, now);
    db.prepare('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
      hashToken(token),
      userId,
      now,
      now + lifetimeMs,
    );
  });
  return token;
}

/** The account a token is for, if it can still be used. */
export function findPasswordReset(db: DB, token: string): UserRow | undefined {
  const row = db
    .prepare('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at >= ?')
    .get(hashToken(token), Date.now()) as { user_id: string } | undefined;
  const user = row && getUserById(db, row.user_id);
  return user && !user.disabled_at ? user : undefined;
}

export async function completePasswordReset(db: DB, token: string, password: string): Promise<UserRow | undefined> {
  if (!findPasswordReset(db, token)) return undefined;
  const passwordHash = await hashPassword(password);
  return transaction(db, () => {
    // Checked again, as another request may have used the token while the password was being hashed.
    const user = findPasswordReset(db, token);
    if (!user) return undefined;
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, user.id);
    return user;
  });
}

/** Signs an account out everywhere. Returns the ended sessions, whose live connections still need closing. */
export function endUserSessions(db: DB, userId: string): string[] {
  const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ? RETURNING token_hash').all(userId) as {
    token_hash: string;
  }[];
  return sessions.map((session) => session.token_hash);
}
