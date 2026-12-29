import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { openDatabase, type DB } from './db.ts';

/** Lets an account use the admin screen. Returns false if there is no such account. */
export const makeAdmin = (db: DB, username: string): boolean =>
  Number(db.prepare('UPDATE users SET is_admin = 1 WHERE username = ?').run(username).changes) > 0;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const username = process.argv[2];
  if (!username || process.argv.length > 3) {
    console.error('Usage: npm run make-admin -- <username>');
    process.exit(2);
  }
  const db = openDatabase(loadConfig().dataDir);
  const found = makeAdmin(db, username);
  db.close();
  if (!found) {
    console.error(`There is no account called "${username}".`);
    process.exit(1);
  }
  console.log(`${username} is now an admin. They'll find the admin screen in their account menu.`);
}
