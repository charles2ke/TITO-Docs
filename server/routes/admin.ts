import { Router } from 'express';
import type { AdminUser } from '../../shared/types.ts';
import type { Collab } from '../collab.ts';
import type { DB } from '../db.ts';
import { badRequest, currentUser, notFound, requireAdmin } from '../http.ts';
import { getUserById, toCurrentUser, type UserRow } from '../models.ts';
import { createPasswordReset, endUserSessions } from '../password-reset.ts';

const ADMIN_LINK_MS = 24 * 60 * 60 * 1000;

type AdminUserRow = UserRow & { last_sign_in: number | null; files: number; storage: number };

const listUsers = (db: DB): AdminUser[] => {
  const rows = db
    .prepare(
      `SELECT users.*,
         (SELECT MAX(created_at) FROM sessions WHERE user_id = users.id) AS last_sign_in,
         (SELECT COUNT(*) FROM files WHERE owner_id = users.id) AS files,
         (SELECT COALESCE(SUM(LENGTH(state)), 0) FROM ydocs JOIN files ON files.id = file_id WHERE owner_id = users.id)
         + (SELECT COALESCE(SUM(LENGTH(state)), 0) FROM versions JOIN files ON files.id = file_id WHERE owner_id = users.id)
         + (SELECT COALESCE(SUM(LENGTH(vc.state)), 0) FROM version_components vc
            JOIN versions v ON v.id = vc.version_id JOIN files f ON f.id = v.file_id WHERE f.owner_id = users.id)
         + (SELECT COALESCE(SUM(size), 0) FROM uploads WHERE owner_id = users.id) AS storage
       FROM users ORDER BY username`,
    )
    .all() as unknown as AdminUserRow[];
  return rows.map((row) => ({
    ...toCurrentUser(row),
    createdAt: row.created_at,
    disabled: !!row.disabled_at,
    lastSignIn: row.last_sign_in,
    files: row.files,
    storage: row.storage,
  }));
};

export function adminRoutes(db: DB, collab: Collab): Router {
  const router = Router();
  router.use(requireAdmin);

  router.get('/users', (_req, res) => {
    res.json({ users: listUsers(db) });
  });

  router.patch('/users/:id', (req, res) => {
    const user = getUserById(db, req.params.id);
    if (!user) throw notFound('There is no such account.');
    const { disabled, admin } = (req.body ?? {}) as { disabled?: unknown; admin?: unknown };
    if (disabled !== undefined && typeof disabled !== 'boolean') throw badRequest('disabled must be true or false.');
    if (admin !== undefined && typeof admin !== 'boolean') throw badRequest('admin must be true or false.');
    // This also means there is always an admin left.
    if (user.id === currentUser(req).id) throw badRequest('You cannot change your own account here.');
    if (admin !== undefined) db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(admin ? 1 : 0, user.id);
    if (disabled !== undefined) {
      db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? Date.now() : null, user.id);
      if (disabled) {
        db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
        collab.closeSessions(endUserSessions(db, user.id));
      }
    }
    res.json({ users: listUsers(db) });
  });

  /** A link the admin passes on themselves. The current password keeps working until the link is used. */
  router.post('/users/:id/reset', (req, res) => {
    const user = getUserById(db, req.params.id);
    if (!user) throw notFound('There is no such account.');
    if (user.disabled_at) throw badRequest('Enable the account first.');
    res.json({ token: createPasswordReset(db, user.id, ADMIN_LINK_MS) });
  });

  return router;
}
