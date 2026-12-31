import { Router, type RequestHandler } from 'express';
import type { Config } from '../config.ts';
import type { Collab } from '../collab.ts';
import { transaction, type DB } from '../db.ts';
import {
  HttpError,
  RateLimiter,
  badRequest,
  currentUser,
  endSession,
  forbidden,
  optionalString,
  requireAuth,
  requireString,
  sessionFromCookieHeader,
  startSession,
} from '../http.ts';
import { createMailer } from '../mail.ts';
import { createUser, getUserById, getUserByUsername, toCurrentUser, type UserRow } from '../models.ts';
import { completePasswordReset, createPasswordReset, endUserSessions, findPasswordReset } from '../password-reset.ts';
import { hashPassword, randomColor, verifyPassword } from '../security.ts';

const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const EMAIL_PATTERN = /^[^\s@<>",;:]+@[^\s@<>",;:]+$/;
const EMAIL_LINK_MS = 60 * 60 * 1000;

export function authRoutes(
  db: DB,
  config: Config,
  collab: Collab,
  credentials = { verifyPassword, hashPassword },
): Router {
  const router = Router();
  const loginLimiter = new RateLimiter(10, 15 * 60 * 1000);
  const loginAddressLimiter = new RateLimiter(30, 15 * 60 * 1000);
  const emailPasswordLimiter = new RateLimiter(10, 15 * 60 * 1000);
  const emailPasswordAddressLimiter = new RateLimiter(30, 15 * 60 * 1000);
  const changePasswordLimiter = new RateLimiter(10, 15 * 60 * 1000);
  const changePasswordAddressLimiter = new RateLimiter(30, 15 * 60 * 1000);
  const registerLimiter = new RateLimiter(20, 60 * 60 * 1000);
  const forgotAddressLimiter = new RateLimiter(20, 60 * 60 * 1000);
  const forgotAccountLimiter = new RateLimiter(3, 60 * 60 * 1000);
  const resetLimiter = new RateLimiter(30, 60 * 60 * 1000);
  const mailer = createMailer(config.mail);
  const verificationRateLimit = (account: RateLimiter, address: RateLimiter): RequestHandler => (req, _res, next) => {
    if (!address.take(req.ip ?? 'unknown') || !account.take(currentUser(req).id)) {
      next(new HttpError(429, 'Too many password attempts. Try again in a few minutes.'));
    } else {
      next();
    }
  };
  const emailPasswordRateLimit = verificationRateLimit(emailPasswordLimiter, emailPasswordAddressLimiter);
  const changePasswordRateLimit = verificationRateLimit(changePasswordLimiter, changePasswordAddressLimiter);
  const revalidate = (cookie: string | undefined, user: UserRow): string => {
    const session = sessionFromCookieHeader(db, cookie);
    if (!session || session.user.id !== user.id) throw new HttpError(401, 'Please sign in.');
    if (session.user.password_hash !== user.password_hash) throw new HttpError(401, 'Current password is incorrect.');
    return session.tokenHash;
  };

  router.get('/config', (_req, res) => {
    res.json({
      allowRegistration: config.allowRegistration,
      emailReset: !!mailer,
      publicUrl: config.publicUrl ?? config.mail?.publicUrl ?? null,
    });
  });

  router.get('/me', (req, res) => {
    res.json({ user: req.user ? toCurrentUser(req.user) : null });
  });

  router.post('/register', async (req, res) => {
    if (!config.allowRegistration) throw forbidden('Registration is disabled on this server.');
    if (!registerLimiter.take(req.ip ?? 'unknown')) throw new HttpError(429, 'Too many sign-ups. Try again later.');
    const username = requireString(req.body?.username, 'Username', { min: 3, max: 32 });
    if (!USERNAME_PATTERN.test(username)) {
      throw badRequest('Username may only contain letters, numbers, dots, dashes and underscores.');
    }
    const password = requireString(req.body?.password, 'Password', { min: 8, max: 200, trim: false });
    const displayName = optionalString(req.body?.displayName, 'Display name', 64) ?? username;
    if (getUserByUsername(db, username)) throw new HttpError(409, 'That username is already taken.');
    const passwordHash = await hashPassword(password);
    let user;
    try {
      user = createUser(db, { username, displayName, passwordHash, color: randomColor() });
    } catch (error) {
      if (String((error as Error).message).includes('UNIQUE')) throw new HttpError(409, 'That username is already taken.');
      throw error;
    }
    startSession(db, config, res, user.id);
    res.status(201).json({ user: toCurrentUser(user) });
  });

  router.post('/login', async (req, res) => {
    const username = requireString(req.body?.username, 'Username', { max: 64 });
    const password = requireString(req.body?.password, 'Password', { max: 200, trim: false });
    const key = `${req.ip}|${username.toLowerCase()}`;
    if (
      !loginAddressLimiter.take(req.ip ?? 'unknown') ||
      !loginLimiter.take(key)
    ) {
      throw new HttpError(429, 'Too many sign-in attempts. Try again in a few minutes.');
    }
    const user = getUserByUsername(db, username);
    // Hash anyway for unknown users so response timing does not reveal which usernames exist.
    const valid = user ? await verifyPassword(password, user.password_hash) : (await hashPassword(password), false);
    if (!user || !valid) throw new HttpError(401, 'Incorrect username or password.');
    const latestUser = getUserById(db, user.id);
    if (!latestUser || latestUser.password_hash !== user.password_hash) {
      throw new HttpError(401, 'Incorrect username or password.');
    }
    if (latestUser.disabled_at) throw forbidden('This account is disabled. Ask the server admin for help.');
    loginLimiter.reset(key);
    startSession(db, config, res, latestUser.id);
    res.json({ user: toCurrentUser(latestUser) });
  });

  router.post('/logout', (req, res) => {
    endSession(db, config, req, res, (tokenHash) => collab.closeSessions([tokenHash]));
    res.json({ ok: true });
  });

  router.patch('/me', requireAuth, (req, res) => {
    const user = currentUser(req);
    const displayName = optionalString(req.body?.displayName, 'Display name', 64);
    const color = req.body?.color;
    if (color !== undefined && (typeof color !== 'string' || !COLOR_PATTERN.test(color))) {
      throw badRequest('Color must be a hex value like #1c7ed6.');
    }
    db.prepare('UPDATE users SET display_name = COALESCE(?, display_name), color = COALESCE(?, color) WHERE id = ?').run(
      displayName ?? null,
      color ?? null,
      user.id,
    );
    res.json({ user: toCurrentUser(getUserById(db, user.id)!) });
  });

  // Changing where reset links go needs the password, so that a borrowed session can't take the account over.
  router.put(
    '/email',
    requireAuth,
    emailPasswordRateLimit,
    // codeql[js/missing-rate-limiting] The preceding custom middleware limits both the account and address.
    async (req, res) => {
      const user = currentUser(req);
      const email = optionalString(req.body?.email, 'Email', 254) ?? null;
      if (email && !EMAIL_PATTERN.test(email)) throw badRequest('That does not look like an email address.');
      const password = requireString(req.body?.password, 'Current password', { max: 200, trim: false });
      if (!(await credentials.verifyPassword(password, user.password_hash))) throw new HttpError(401, 'Current password is incorrect.');
      const updated = transaction(db, () => {
        revalidate(req.headers.cookie, user);
        const result = db.prepare('UPDATE users SET email = ? WHERE id = ? AND password_hash = ? AND disabled_at IS NULL')
          .run(email, user.id, user.password_hash);
        if (!result.changes) throw new HttpError(401, 'Current password is incorrect.');
        db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
        return getUserById(db, user.id)!;
      });
      emailPasswordLimiter.reset(user.id);
      res.json({ user: toCurrentUser(updated) });
    },
  );

  router.post('/forgot', (req, res) => {
    if (!mailer) throw new HttpError(404, 'This server cannot send email. Ask the server admin for a reset link.');
    const account = requireString(req.body?.account, 'Username or email', { max: 254 });
    if (!forgotAddressLimiter.take(req.ip ?? 'unknown')) throw new HttpError(429, 'Too many requests. Try again later.');
    // The same answer whether or not the account exists, sent before any email so that timing doesn't tell either.
    res.json({ ok: true });
    const users = db
      .prepare('SELECT * FROM users WHERE (username = ? OR email = ?) AND email IS NOT NULL AND disabled_at IS NULL')
      .all(account, account) as unknown as UserRow[];
    for (const user of users) {
      if (!forgotAccountLimiter.take(user.id)) continue;
      const token = createPasswordReset(db, user.id, EMAIL_LINK_MS);
      mailer
        .sendPasswordReset({ to: user.email!, name: user.display_name, username: user.username, token })
        .catch((error: unknown) => console.error('Could not send a password reset email:', error));
    }
  });

  router.post('/reset/check', (req, res) => {
    if (!resetLimiter.take(req.ip ?? 'unknown')) throw new HttpError(429, 'Too many requests. Try again later.');
    const user = findPasswordReset(db, requireString(req.body?.token, 'Token', { max: 200 }));
    if (!user) throw badRequest('This link has expired or was already used. Ask for a new one.');
    res.json({ username: user.username });
  });

  router.post('/reset', async (req, res) => {
    if (!resetLimiter.take(req.ip ?? 'unknown')) throw new HttpError(429, 'Too many requests. Try again later.');
    const token = requireString(req.body?.token, 'Token', { max: 200 });
    const password = requireString(req.body?.password, 'New password', { min: 8, max: 200, trim: false });
    const user = await completePasswordReset(db, token, password);
    if (!user) throw badRequest('This link has expired or was already used. Ask for a new one.');
    collab.closeSessions(endUserSessions(db, user.id));
    res.json({ username: user.username });
  });

  router.post(
    '/password',
    requireAuth,
    changePasswordRateLimit,
    // codeql[js/missing-rate-limiting] The preceding custom middleware limits both the account and address.
    async (req, res) => {
      const user = currentUser(req);
      const current = requireString(req.body?.currentPassword, 'Current password', { max: 200, trim: false });
      const next = requireString(req.body?.newPassword, 'New password', { min: 8, max: 200, trim: false });
      if (!(await credentials.verifyPassword(current, user.password_hash))) throw new HttpError(401, 'Current password is incorrect.');
      const passwordHash = await credentials.hashPassword(next);
      const revoked = transaction(db, () => {
        const tokenHash = revalidate(req.headers.cookie, user);
        const result = db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ? AND disabled_at IS NULL')
          .run(passwordHash, user.id, user.password_hash);
        if (!result.changes) throw new HttpError(401, 'Current password is incorrect.');
        db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
        return db
          .prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? RETURNING token_hash')
          .all(user.id, tokenHash) as { token_hash: string }[];
      });
      changePasswordLimiter.reset(user.id);
      collab.closeSessions(revoked.map((session) => session.token_hash));
      res.json({ ok: true });
    },
  );

  return router;
}
