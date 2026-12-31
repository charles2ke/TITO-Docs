import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { openDatabase, transaction, type DB } from './db.ts';
import { getUserByUsername } from './models.ts';
import { hashPassword } from './security.ts';

/**
 * Gives an account a new random password and signs it out everywhere. Returns the new password, or null if there is no
 * such account.
 */
export async function resetPassword(db: DB, username: string): Promise<string | null> {
  const user = getUserByUsername(db, username);
  if (!user) return null;
  const password = randomBytes(12).toString('base64url');
  const passwordHash = await hashPassword(password);
  transaction(db, () => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
  });
  return password;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const username = process.argv[2];
  if (!username || process.argv.length > 3) {
    console.error('Usage: npm run reset-password -- <username>');
    process.exit(2);
  }
  const db = openDatabase(loadConfig().dataDir);
  const password = await resetPassword(db, username);
  db.close();
  if (password === null) {
    console.error(`There is no account called "${username}".`);
    process.exit(1);
  }
  console.log(`New password for ${username}: ${password}`);
  console.log('They have been signed out everywhere. Ask them to change this password in their settings.');
}
