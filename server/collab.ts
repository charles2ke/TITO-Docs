import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type Connection, type ConnectionConfiguration, type WebSocketLike } from '@hocuspocus/server';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import * as Y from 'yjs';
import { commentsUpdateAllowed } from './comments.ts';
import { restoreComponent, savePageVersion, trackPageComponents } from './components.ts';
import type { Config } from './config.ts';
import { transaction, type DB } from './db.ts';
import { isAllowedOrigin, sessionFromCookieHeader } from './http.ts';
import {
  getAclRoot,
  getFile,
  getRole,
  getStoredState,
  pruneAutoVersions,
  storeState,
  toPublicUser,
  type FileRow,
} from './models.ts';
import { extractText } from './text.ts';
import { carryOverMoves, readLateChanges, type LateChanges } from '../shared/moves.ts';
import { canComment, canEdit, commentsDocName, type PublicUser, type StatelessMessage } from '../shared/types.ts';

export interface CollabContext {
  user: PublicUser;
  sessionHash: string;
}

const AUTO_VERSION_INTERVAL_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 25_000;
/** The y-protocols sync message that only carries a state vector, not changes. */
const SYNC_STEP_1 = 0;
/** Connections still being set up after this long have failed, so they no longer need access updates. */
const SETUP_TIMEOUT_MS = 60_000;

/** A connection that has been authenticated but isn't in its document's list of connections yet. */
interface PendingConnection {
  config: ConnectionConfiguration;
  userId: string;
  fileId: string;
  kind: 'content' | 'comments';
  since: number;
}

/** Hocuspocus logs hook errors that have a message; expected denials are not worth logging. */
const denied = (reason: string): Error => Object.assign(new Error(), { reason });

export function parseDocName(name: string): { fileId: string; kind: 'content' | 'comments' } | null {
  const [fileId, suffix, ...rest] = name.split(':');
  if (!fileId || rest.length) return null;
  if (suffix === undefined) return { fileId, kind: 'content' };
  if (suffix === 'comments') return { fileId, kind: 'comments' };
  return null;
}

/** Whether someone may open one of a file's collaboration documents, and if so whether only to read it. */
function documentAccess(db: DB, userId: string, file: FileRow, kind: 'content' | 'comments'): { readOnly: boolean } | null {
  const role = getRole(db, userId, file);
  if (!role) return null;
  // Workspace documents only carry presence and server notifications. Everything in a trashed workspace is read-only too.
  if (file.trashed_at || file.type === 'workspace' || getAclRoot(db, file)?.trashed_at) return { readOnly: true };
  return { readOnly: kind === 'comments' ? !canComment(role) : !canEdit(role) };
}

export interface Collab {
  hocuspocus: Hocuspocus<CollabContext>;
  /** Latest state of a collaboration document (live in-memory state when loaded). */
  getState(name: string): Uint8Array | null;
  /** Puts a component's content back to a saved state, for everyone who has it open too. */
  restoreComponent(fileId: string, state: Uint8Array, user: PublicUser, authorize?: () => void): Promise<void>;
  broadcast(fileId: string, message: StatelessMessage): void;
  /** Disconnects every client from a file's documents (after deletion or trashing). */
  closeFile(fileId: string): void;
  /** Disconnects every collaboration socket authenticated with one of these sessions. */
  closeSessions(tokenHashes: string[]): void;
  /**
   * Applies sharing changes (and trashing) to everyone connected to these files: roles change in place, people who lost
   * access are disconnected, and every client re-checks the files.
   */
  refreshAccess(fileIds: string[]): void;
  /** Handles WebSocket upgrades on `/collab`. With `exclusive`, other upgrade requests are refused. */
  attach(server: HttpServer, options: { exclusive: boolean }): void;
  destroy(): Promise<void>;
}

export function createCollab(db: DB, config: Config): Collab {
  /** Connections whose current message broke the comment rules (they are read-only until it has been handled). */
  const refused = new WeakSet<Connection>();
  /**
   * Access changes made while a connection is being set up are applied to its configuration, which Hocuspocus reads
   * when it creates the connection, and checked again once it has connected.
   */
  const pending = new Set<PendingConnection>();
  /** New content in the message a connection is sending, which may belong to a block that has been moved. */
  const lateChanges = new WeakMap<Connection, LateChanges>();
  const getState = (name: string): Uint8Array | null => {
    const live = hocuspocus.documents.get(name);
    return live ? Y.encodeStateAsUpdate(live) : (getStoredState(db, name) ?? null);
  };

  /** Saves an automatic version unless the last version is recent. */
  const autoVersion = (fileId: string, load: () => Y.Doc, userId: string | null): void => {
    const last = db.prepare('SELECT MAX(created_at) AS at FROM versions WHERE file_id = ?').get(fileId) as { at: number | null };
    if (last.at !== null && Date.now() - last.at < AUTO_VERSION_INTERVAL_MS) return;
    savePageVersion(db, fileId, load(), getState, { auto: true, userId });
    pruneAutoVersions(db, fileId);
  };

  const hocuspocus: Hocuspocus<CollabContext> = new Hocuspocus<CollabContext>({
    name: 'titodocs',
    quiet: true,
    debounce: 1500,
    maxDebounce: 8000,

    async onAuthenticate({ documentName, context, connectionConfig }) {
      const parsed = parseDocName(documentName);
      const file = parsed && getFile(db, parsed.fileId);
      const access = parsed && file && context.user ? documentAccess(db, context.user.id, file, parsed.kind) : null;
      if (!access) throw denied('forbidden');
      connectionConfig.readOnly = access.readOnly;
      const now = Date.now();
      for (const entry of pending) if (now - entry.since > SETUP_TIMEOUT_MS) pending.delete(entry);
      pending.add({ config: connectionConfig, userId: context.user.id, fileId: file!.id, kind: parsed!.kind, since: now });
    },

    async connected({ connection, connectionConfig, context }) {
      const entry = [...pending].find((item) => item.config === connectionConfig);
      if (!entry) return;
      pending.delete(entry);
      const file = getFile(db, entry.fileId);
      const access = file && documentAccess(db, context.user.id, file, entry.kind);
      connection.sendStateless(JSON.stringify({ type: 'access' } satisfies StatelessMessage));
      if (access) {
        connection.readOnly = access.readOnly;
      } else {
        connection.close();
      }
    },

    // Comment rules are checked here too, so that a modified client cannot break them. A change that breaks them is
    // refused like a change from someone who may only read: it is not applied, and the client is told so.
    async beforeSync({ documentName, document, connection, context, type, payload }) {
      if (type === SYNC_STEP_1 || connection.readOnly) return;
      if (parseDocName(documentName)?.kind === 'content') {
        const late = readLateChanges(document, payload);
        if (late) lateChanges.set(connection, late);
        return;
      }
      const file = getFile(db, parseDocName(documentName)!.fileId);
      const moderator = !!file && canEdit(getRole(db, context.user.id, file));
      if (!commentsUpdateAllowed(document, payload, context.user.id, moderator)) {
        connection.readOnly = true;
        refused.add(connection);
      }
    },

    async afterHandleMessage({ documentName, connection, context }) {
      if (!refused.delete(connection)) return;
      const parsed = parseDocName(documentName);
      const file = parsed && getFile(db, parsed.fileId);
      const access = parsed && file ? documentAccess(db, context.user.id, file, parsed.kind) : null;
      if (access) connection.readOnly = access.readOnly;
      else connection.close();
    },

    async onLoadDocument({ documentName }) {
      const parsed = parseDocName(documentName);
      if (!parsed || !getFile(db, parsed.fileId)) throw denied('not-found');
      return getStoredState(db, documentName);
    },

    async afterLoadDocument({ documentName, document }) {
      if (parseDocName(documentName)?.kind !== 'content') return;
      document.on('afterTransaction', (tr: Y.Transaction) => {
        const connection = (tr.origin as { connection?: Connection } | null)?.connection;
        if (!connection) return;
        const late = lateChanges.get(connection) ?? null;
        lateChanges.delete(connection);
        carryOverMoves(tr, late);
      });
    },

    async onStoreDocument({ documentName, document, lastContext }) {
      const parsed = parseDocName(documentName);
      const file = parsed && getFile(db, parsed.fileId);
      if (!parsed || !file) return;
      const state = Y.encodeStateAsUpdate(document);
      const now = Date.now();
      const userId = (lastContext as CollabContext | undefined)?.user?.id ?? null;
      transaction(db, () => {
        storeState(db, documentName, file.id, state);
        if (parsed.kind !== 'content' || file.type === 'workspace') return;
        db.prepare('UPDATE files SET updated_at = ?, updated_by = COALESCE(?, updated_by), text_content = ? WHERE id = ?').run(
          now,
          userId,
          extractText(document, file.type),
          file.id,
        );
        if (file.type === 'page') trackPageComponents(db, file.id, document);
        autoVersion(file.id, () => document, userId);
        if (file.type !== 'component') return;
        // A page's history covers its components, so changing one of them counts as changing the page.
        const pages = db
          .prepare(
            `SELECT p.id FROM page_components c JOIN files p ON p.id = c.page_id WHERE c.component_id = ? AND p.trashed_at IS NULL`,
          )
          .all(file.id) as { id: string }[];
        for (const page of pages) {
          autoVersion(
            page.id,
            () => {
              const doc = new Y.Doc();
              const pageState = getState(page.id);
              if (pageState) Y.applyUpdate(doc, pageState);
              return doc;
            },
            userId,
          );
        }
      });
    },
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const sessionSockets = new Map<string, Set<WebSocket>>();

  const handleSocket = (ws: WebSocket, req: IncomingMessage, user: PublicUser, sessionHash: string): void => {
    const headers = new Headers();
    for (const name of ['origin', 'user-agent']) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const request = new Request(new URL(req.url ?? '/', 'http://localhost'), { headers });
    const connection = hocuspocus.handleConnection(ws as unknown as WebSocketLike, request, { user, sessionHash });
    const sockets = sessionSockets.get(sessionHash) ?? new Set<WebSocket>();
    sockets.add(ws);
    sessionSockets.set(sessionHash, sockets);
    const heartbeat = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, HEARTBEAT_MS);
    ws.on('message', (data: RawData) => connection.handleMessage(toUint8Array(data)));
    ws.on('pong', () => connection.touch());
    ws.on('error', (error) => console.warn('collab socket error:', error.message));
    ws.on('close', (code, reason) => {
      clearInterval(heartbeat);
      sockets.delete(ws);
      if (sockets.size === 0) sessionSockets.delete(sessionHash);
      connection.handleClose({ code, reason: reason.toString() });
    });
  };

  return {
    hocuspocus,

    getState,

    async restoreComponent(fileId, state, user, authorize) {
      const connection = await hocuspocus.openDirectConnection(fileId, { user, sessionHash: '' });
      try {
        await connection.transact((document) => {
          authorize?.();
          restoreComponent(document, state);
        });
      } finally {
        await connection.disconnect();
      }
    },

    broadcast(fileId, message) {
      hocuspocus.documents.get(fileId)?.broadcastStateless(JSON.stringify(message));
    },

    closeFile(fileId) {
      this.broadcast(fileId, { type: 'access' });
      hocuspocus.closeConnections(fileId);
      hocuspocus.closeConnections(commentsDocName(fileId));
    },

    closeSessions(tokenHashes) {
      for (const tokenHash of tokenHashes) {
        for (const socket of sessionSockets.get(tokenHash) ?? []) socket.terminate();
      }
    },

    refreshAccess(fileIds) {
      for (const fileId of fileIds) {
        const file = getFile(db, fileId);
        this.broadcast(fileId, { type: 'access' });
        for (const kind of ['content', 'comments'] as const) {
          const name = kind === 'content' ? fileId : commentsDocName(fileId);
          for (const connection of hocuspocus.documents.get(name)?.getConnections() ?? []) {
            const access = file && documentAccess(db, (connection.context as CollabContext).user.id, file, kind);
            // Hocuspocus checks `readOnly` for every incoming update, so a new role applies without reconnecting.
            if (access) connection.readOnly = access.readOnly;
            else connection.close();
          }
        }
        for (const entry of pending) {
          if (entry.fileId !== fileId) continue;
          const access = file && documentAccess(db, entry.userId, file, entry.kind);
          // Read-only until the `connected` hook closes it, if access was lost.
          entry.config.readOnly = access ? access.readOnly : true;
        }
      }
    },

    attach(server, { exclusive }) {
      server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const { pathname } = new URL(req.url ?? '/', 'http://localhost');
        if (pathname !== '/collab') {
          if (exclusive) socket.destroy();
          return;
        }
        if (!isAllowedOrigin(req.headers, config)) return rejectUpgrade(socket, 403, 'Forbidden');
        const session = sessionFromCookieHeader(db, req.headers.cookie);
        if (!session) return rejectUpgrade(socket, 401, 'Unauthorized');
        wss.handleUpgrade(req, socket, head, (ws) =>
          handleSocket(ws, req, toPublicUser(session.user), session.tokenHash),
        );
      });
    },

    async destroy() {
      hocuspocus.closeConnections();
      hocuspocus.flushPendingStores();
      const deadline = Date.now() + 5000;
      while (hocuspocus.getDocumentsCount() > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Closing the server does not close open sockets, and the HTTP server waits for them.
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

function toUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
