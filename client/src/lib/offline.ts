import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

/**
 * What this browser keeps so that files can be opened and edited without a connection: responses about files that have
 * been opened, and the content of their collaboration documents. All of it belongs to one account and is deleted when
 * that account signs out.
 */
const DATABASE = 'titodocs-offline';
const STORE = 'values';

/** What is known about a stored collaboration document. */
interface RoomRecord {
  /** The server's content has been received at least once, so the stored copy is complete enough to edit. */
  synced?: boolean;
  /** There are changes the server has not confirmed. */
  pending?: boolean;
}

let userId: string | null = null;
let database: Promise<IDBDatabase | null> | null = null;
const activeWriters = new Map<string, Set<() => Promise<void>>>();

/** Resolves to null where IndexedDB is unavailable (some private windows): the app then works online only. */
const open = (): Promise<IDBDatabase | null> =>
  (database ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

const read = <T,>(key: string) => run('readonly', (store) => store.get(key) as IDBRequest<T | undefined>);
const write = (key: string, value: unknown) => run('readwrite', (store) => store.put(value, key));
const remove = (key: string) => run('readwrite', (store) => store.delete(key));
const keys = async (prefix: string) =>
  ((await run('readonly', (store) => store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)))) ?? []) as string[];

export function setOfflineUser(id: string | null): void {
  userId = id;
}

// ------------------------------------------------------------------ responses

const ACCOUNT = '/auth/me';
const CACHED_PATHS = /^\/(auth\/me|files\?view=[^&]*(&type=[^&]*)?|files\/[^/?]+(\/pages)?)$/;

const responseKey = (path: string): string | null => {
  if (!CACHED_PATHS.test(path)) return null;
  if (path === ACCOUNT) return ACCOUNT;
  return userId && `response:${userId}:${path}`;
};

export function rememberResponse(path: string, value: unknown): void {
  const key = responseKey(path);
  if (key) void write(key, value);
}

export async function recallResponse<T>(path: string): Promise<T | undefined> {
  const key = responseKey(path);
  return key ? read<T>(key) : undefined;
}

// ------------------------------------------------------------------ collaboration documents

const contentName = (user: string, room: string) => `titodocs:${user}:${room}`;
const recordKey = (user: string, room: string) => `room:${user}:${room}`;

/** Deletes the stored copy of a file that the server says is gone or no longer accessible. */
export async function forgetFile(id: string): Promise<void> {
  if (!userId) return;
  for (const path of [`/files/${id}`, `/files/${id}/pages`]) await remove(`response:${userId}:${path}`);
  for (const room of [id, `${id}:comments`]) {
    // Unsent changes stay until the server has refused them (see `forget`).
    if ((await read<RoomRecord>(recordKey(userId, room)))?.pending) continue;
    indexedDB.deleteDatabase(contentName(userId, room));
    await remove(recordKey(userId, room));
  }
}

/**
 * Browsers abandon IndexedDB writes that are under way when a page closes, which would lose what was typed just before.
 * The latest changes are therefore also written to localStorage, at once, when the page is hidden.
 */
const RECENT_MS = 5000;
const lastWordsKey = (user: string, room: string) => `titodocs-latest:${user}:${room}`;

const storageKeys = (prefix: string): string[] => {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
};
const lastWordsKeys = (user: string) => storageKeys(lastWordsKey(user, ''));

function readLastWords(key: string): Uint8Array | null {
  try {
    const stored = localStorage.getItem(key);
    return stored ? Uint8Array.from(atob(stored), (char) => char.charCodeAt(0)) : null;
  } catch {
    return null;
  }
}

function setStorageKey(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage full or blocked; IndexedDB has the normal copy.
  }
}

function removeStorageKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage disabled or blocked.
  }
}

interface LastWordsKeeper {
  setPending(value: boolean): void;
  stop(): void;
}

function keepLastWords(
  owner: string,
  key: string,
  doc: Y.Doc,
  persistence: IndexeddbPersistence,
  initiallyPending: boolean,
): LastWordsKeeper {
  let recent: { at: number; update: Uint8Array }[] = [];
  let pending = initiallyPending;
  const onUpdate = (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (origin === persistence || !transaction.local) return;
    pending = true;
    const now = Date.now();
    recent = recent.filter(({ at }) => now - at < RECENT_MS);
    recent.push({ at: now, update });
  };
  const onHide = () => {
    if (userId !== owner || !pending || !recent.length) return;
    try {
      const earlier = readLastWords(key);
      const update = Y.mergeUpdates([...(earlier ? [earlier] : []), ...recent.map((entry) => entry.update)]);
      setStorageKey(key, btoa(Array.from(update, (byte) => String.fromCharCode(byte)).join('')));
    } catch {
      // Storage is full or blocked; IndexedDB has most likely stored the changes anyway.
    }
  };
  const stop = () => {
    doc.off('update', onUpdate);
    window.removeEventListener('pagehide', onHide);
  };
  doc.on('update', onUpdate);
  window.addEventListener('pagehide', onHide);
  return {
    setPending(value) {
      pending = value;
      if (!value) {
        recent = [];
        removeStorageKey(key);
      }
    },
    stop,
  };
}

function trackWriter(owner: string, doc: Y.Doc, stop: () => Promise<void>): () => Promise<void> {
  let stopping: Promise<void> | null = null;
  const onDestroy = () => {
    void trackedStop();
  };
  const trackedStop = () => {
    if (stopping) return stopping;
    doc.off('destroy', onDestroy);
    const writers = activeWriters.get(owner);
    writers?.delete(trackedStop);
    if (!writers?.size) activeWriters.delete(owner);
    stopping = stop();
    return stopping;
  };
  let writers = activeWriters.get(owner);
  if (!writers) activeWriters.set(owner, (writers = new Set()));
  writers.add(trackedStop);
  doc.on('destroy', onDestroy);
  return trackedStop;
}

export interface StoredRoom {
  persistence: IndexeddbPersistence;
  synced: boolean;
  pending: boolean;
  save(patch: RoomRecord): void;
  /** Deletes the stored copy, e.g. when access to the file was lost. */
  forget(): Promise<void>;
}

/** Loads the stored copy of a collaboration document into `doc` and keeps it up to date. */
export async function storeRoom(room: string, doc: Y.Doc): Promise<StoredRoom | null> {
  if (!userId || !(await open())) return null;
  const owner = userId;
  const key = recordKey(owner, room);
  const record = (await read<RoomRecord>(key)) ?? {};
  if (doc.isDestroyed) return null;
  const persistence = new IndexeddbPersistence(contentName(owner, room), doc);
  await persistence.whenSynced;
  if (doc.isDestroyed || userId !== owner) {
    await persistence.destroy();
    return null;
  }
  const lastWords = lastWordsKey(owner, room);
  const latest = readLastWords(lastWords);
  if (latest) {
    Y.applyUpdate(doc, latest);
    record.pending = true;
    await write(key, record);
    removeStorageKey(lastWords);
  }
  const keeper = keepLastWords(owner, lastWords, doc, persistence, !!record.pending);
  const stopWriting = trackWriter(owner, doc, async () => {
    keeper.stop();
    await persistence.destroy();
  });
  let forgotten = false;
  return {
    persistence,
    synced: !!record.synced,
    pending: !!record.pending,
    save(patch) {
      if (forgotten || userId !== owner) return;
      if (patch.pending !== undefined) keeper.setPending(patch.pending);
      Object.assign(record, patch);
      void write(key, { ...record });
    },
    async forget() {
      forgotten = true;
      await stopWriting();
      removeStorageKey(lastWords);
      await persistence.clearData();
      await remove(key);
      const path = `/files/${room.split(':')[0]}`;
      for (const suffix of ['', '/pages']) {
        const response = responseKey(path + suffix);
        if (response) await remove(response);
      }
    },
  };
}

/** The collaboration documents with changes that the server has not received. */
export async function pendingRooms(): Promise<string[]> {
  if (!userId) return [];
  const prefix = recordKey(userId, '');
  const names = new Set<string>();
  for (const key of await keys(prefix)) if ((await read<RoomRecord>(key))?.pending) names.add(key.slice(prefix.length));
  for (const key of lastWordsKeys(userId)) names.add(key.slice(lastWordsKey(userId, '').length));
  return [...names];
}

/** Deletes everything stored for the signed-in account. */
export async function forgetAccount(): Promise<void> {
  if (!userId) return;
  const owner = userId;
  const stopping = [...(activeWriters.get(owner) ?? [])].map((stop) => stop());
  // Room records that are still open stop storing anything while their persistence connections close.
  userId = null;
  await Promise.all(stopping);
  const prefix = recordKey(owner, '');
  for (const key of await keys(prefix)) {
    indexedDB.deleteDatabase(contentName(owner, key.slice(prefix.length)));
    await remove(key);
  }
  for (const key of await keys(`response:${owner}:`)) await remove(key);
  for (const key of lastWordsKeys(owner)) removeStorageKey(key);
  await remove(ACCOUNT);
  if ('caches' in window) await caches.delete('titodocs-images');
}

// ------------------------------------------------------------------ app files

/** Lets the app itself load without a connection. Browsers only allow this on HTTPS and localhost. */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker
    .register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(({ active }) => {
      // Files that loaded before the service worker took over.
      const urls = performance.getEntriesByType('resource').map((entry) => entry.name);
      active?.postMessage({ type: 'cache', urls });
    })
    .catch(() => undefined);
}
