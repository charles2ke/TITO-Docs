import { HocuspocusProvider, HocuspocusProviderWebsocket, MessageType, WebSocketStatus } from '@hocuspocus/provider';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import type { PublicUser, StatelessMessage } from '@shared/types';
import { pendingRooms, setOfflineUser, storeRoom, type StoredRoom } from './lib/offline';

/** One collaboration document (`<fileId>` or `<fileId>:comments`) shared by every view that uses it. */
export interface Room {
  name: string;
  doc: Y.Doc;
  provider: RoomProvider;
}

export interface AwarenessUser {
  id: string;
  name: string;
  color: string;
  colorLight: string;
}

interface Entry extends Room {
  refs: number;
  releaseTimer?: ReturnType<typeof setTimeout>;
  releaseListeners?: {
    synced: ({ state }: { state: boolean }) => void;
    unsynced: () => void;
  };
  /** The server closed this document, or refused access to it, while the socket stayed open. */
  dropped?: boolean;
}

/**
 * Sends the changes made while offline before asking for everyone else's. The other way round, Yjs would drop what was
 * typed into a block that someone deleted or moved meanwhile before the server had a chance to see it.
 */
class RoomProvider extends HocuspocusProvider {
  stored: StoredRoom | null = null;
  /** There are changes the server has not confirmed. */
  pending = false;

  override startSync(): void {
    const { pending } = this;
    if (pending) this.documentUpdateHandler(Y.encodeStateAsUpdate(this.document), null);
    super.startSync();
    // `startSync` resets the count of unconfirmed messages, which has to include the update above.
    if (pending) this.incrementUnsyncedChanges();
  }

  // Without a connection there is no need to queue messages: `startSync` sends everything.
  override send(...args: Parameters<HocuspocusProvider['send']>): void {
    if (this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN) super.send(...args);
  }

  setStored(stored: StoredRoom | null): void {
    this.stored = stored;
    this.pending ||= !!stored?.pending;
    this.emit('stored');
  }

  setPending(pending: boolean): void {
    if (this.pending === pending) return;
    this.pending = pending;
    this.stored?.save({ pending });
  }
}

let socket: HocuspocusProviderWebsocket | null = null;
let localUser: AwarenessUser | null = null;
const rooms = new Map<string, Entry>();

const getSocket = (): HocuspocusProviderWebsocket => {
  if (socket) return socket;
  socket = new HocuspocusProviderWebsocket({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`,
    maxDelay: 10_000,
  });
  socket.on('status', ({ status }: { status: WebSocketStatus }) => {
    if (status === WebSocketStatus.Connected) void syncPendingRooms();
  });
  return socket;
};

// Otherwise it can take half a minute to notice that the connection is gone.
window.addEventListener('offline', () => socket?.webSocket?.close());

export const toAwarenessUser = (user: PublicUser): AwarenessUser => ({
  id: user.id,
  name: user.displayName,
  color: user.color,
  colorLight: `${user.color}33`,
});

export function setCollabUser(user: PublicUser | null): void {
  setOfflineUser(user?.id ?? null);
  localUser = user && toAwarenessUser(user);
  for (const room of rooms.values()) room.provider.setAwarenessField('user', localUser);
}

/**
 * Stops using a document the server dropped. The provider leaves without the close message that `detach` would send:
 * the server queues messages for documents the socket has no connection to, and would replay that one against the
 * next connection to the document, closing it at once.
 */
function drop(entry: Entry): void {
  if (entry.dropped) return;
  entry.dropped = true;
  const { providerMap } = getSocket().configuration;
  if (providerMap.get(entry.provider.effectiveName) === entry.provider) providerMap.delete(entry.provider.effectiveName);
  entry.provider.detach();
}

function clearRelease(entry: Entry): void {
  clearTimeout(entry.releaseTimer);
  entry.releaseTimer = undefined;
  if (!entry.releaseListeners) return;
  entry.provider.off('synced', entry.releaseListeners.synced);
  entry.provider.off('unsyncedChanges', entry.releaseListeners.unsynced);
  entry.releaseListeners = undefined;
}

function destroyWhenSettled(entry: Entry): void {
  if (entry.refs > 0) {
    clearRelease(entry);
    return;
  }
  if (!entry.provider.isSynced || entry.provider.hasUnsyncedChanges) return;
  clearRelease(entry);
  if (rooms.get(entry.name) !== entry) return;
  rooms.delete(entry.name);
  entry.provider.destroy();
  entry.doc.destroy();
}

/**
 * Joins a room, reusing the existing connection when another view already has it open
 * (e.g. the same Loop component embedded twice). Rooms are released after a short delay
 * so quick remounts do not reconnect.
 */
export function acquireRoom(name: string): { room: Room; release: () => void } {
  let entry = rooms.get(name);
  if (!entry) {
    const doc = new Y.Doc();
    const provider = new RoomProvider({ websocketProvider: getSocket(), name, document: doc });
    const created: Entry = { name, doc, provider, refs: 0 };
    // A close while the socket stays open means the server dropped just this document (access lost, file deleted).
    provider.on('close', () => {
      if (getSocket().status === WebSocketStatus.Connected) drop(created);
    });
    provider.on('authenticationFailed', () => {
      void onRefused(created)
        .catch(() => undefined)
        .finally(() => {
          drop(created);
          void provider.stored?.forget().catch(() => undefined);
        });
    });
    doc.on('update', (_update: Uint8Array, origin: unknown) => {
      if (origin !== provider && origin !== provider.stored?.persistence && !loading) provider.setPending(true);
    });
    const onConfirmed = () => {
      if (!provider.isSynced || loading) return;
      if (!provider.hasUnsyncedChanges) provider.setPending(false);
      if (!provider.stored?.synced) {
        provider.stored?.save({ synced: true });
        if (provider.stored) provider.stored.synced = true;
      }
    };
    provider.on('synced', onConfirmed);
    provider.on('unsyncedChanges', onConfirmed);
    provider.on('message', ({ message }: { message: { readVarString(): string; readVarUint(): number } }) => {
      message.readVarString();
      if (message.readVarUint() === MessageType.SyncStatus && message.readVarUint() === 0) void onRefused(created);
    });
    // The stored copy is loaded first, so that changes made offline are sent as soon as the room connects.
    let loading = true;
    void storeRoom(name, doc)
      .catch(() => null)
      .then((stored) => {
        loading = false;
        if (doc.isDestroyed) return;
        provider.setStored(stored);
        provider.attach();
      });
    if (localUser) provider.setAwarenessField('user', localUser);
    entry = created;
    rooms.set(name, entry);
  } else if (entry.dropped) {
    // Ask again: access may be back (e.g. the file was restored or shared again).
    entry.dropped = false;
    entry.provider.attach();
  }
  const current = entry;
  clearRelease(current);
  current.refs += 1;
  let released = false;
  return {
    room: current,
    release() {
      if (released) return;
      released = true;
      current.refs -= 1;
      if (current.refs > 0) return;
      current.releaseTimer = setTimeout(() => {
        current.releaseTimer = undefined;
        const synced = () => destroyWhenSettled(current);
        const unsynced = () => destroyWhenSettled(current);
        current.releaseListeners = { synced, unsynced };
        current.provider.on('synced', synced);
        current.provider.on('unsyncedChanges', unsynced);
        destroyWhenSettled(current);
      }, 2000);
    },
  };
}

export function useRoom(name: string | null): Room | null {
  const [room, setRoom] = useState<Room | null>(null);
  useEffect(() => {
    if (!name) return;
    const { room: acquired, release } = acquireRoom(name);
    setRoom(acquired);
    return () => {
      release();
      setRoom(null);
    };
  }, [name]);
  return room && room.name === name ? room : null;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

export interface RoomStatus {
  synced: boolean;
  status: ConnectionStatus;
  /** Local changes not yet acknowledged by the server. */
  unsynced: boolean;
  /** Local changes that would be lost by closing the page: the server doesn't have them and they aren't stored here. */
  atRisk: boolean;
  /** Set when the server refused access to the document. */
  denied: string | null;
}

export function useRoomStatus(room: Room | null): RoomStatus {
  const read = (): RoomStatus => ({
    synced: !!room?.provider.isSynced,
    status: (room?.provider.configuration.websocketProvider.status as ConnectionStatus | undefined) ?? 'connecting',
    unsynced: !!room?.provider.hasUnsyncedChanges,
    atRisk: !!room?.provider.hasUnsyncedChanges && !room.provider.stored,
    denied: null,
  });
  const [state, setState] = useState<RoomStatus>(read);

  useEffect(() => {
    if (!room) return;
    const { provider } = room;
    setState(read());
    const update = (patch: Partial<RoomStatus>) => setState((previous) => ({ ...previous, ...patch }));
    const onSynced = ({ state: synced }: { state: boolean }) => update({ synced });
    const onStatus = ({ status }: { status: ConnectionStatus }) => update({ status });
    const onUnsynced = () => update({ unsynced: provider.hasUnsyncedChanges, atRisk: provider.hasUnsyncedChanges && !provider.stored });
    const onDenied = ({ reason }: { reason: string }) => update({ denied: reason || 'forbidden' });
    provider.on('synced', onSynced);
    provider.on('status', onStatus);
    provider.on('unsyncedChanges', onUnsynced);
    provider.on('authenticationFailed', onDenied);
    return () => {
      provider.off('synced', onSynced);
      provider.off('status', onStatus);
      provider.off('unsyncedChanges', onUnsynced);
      provider.off('authenticationFailed', onDenied);
    };
  }, [room]);

  return state;
}

/** Calls `handler` for each server notification (`meta`, `tree`, `deleted`) sent over a room. */
export function useStateless(room: Room | null, handler: (message: StatelessMessage) => void): void {
  useEffect(() => {
    if (!room) return;
    const listener = ({ payload }: { payload: string }) => {
      try {
        handler(JSON.parse(payload) as StatelessMessage);
      } catch {
        // Ignore malformed messages.
      }
    };
    room.provider.on('stateless', listener);
    return () => {
      room.provider.off('stateless', listener);
    };
  }, [room, handler]);
}

/** Distinct people currently connected to a room (one entry per user, even with several tabs). */
export function usePresence(room: Room | null): AwarenessUser[] {
  const [people, setPeople] = useState<AwarenessUser[]>([]);
  useEffect(() => {
    const awareness = room?.provider.awareness;
    if (!awareness) return;
    const update = () => {
      const seen = new Map<string, AwarenessUser>();
      for (const [clientId, state] of awareness.getStates()) {
        const user = (state as { user?: AwarenessUser }).user;
        if (!user?.id || clientId === awareness.clientID || user.id === localUser?.id || seen.has(user.id)) continue;
        seen.set(user.id, user);
      }
      setPeople([...seen.values()]);
    };
    update();
    awareness.on('change', update);
    return () => awareness.off('change', update);
  }, [room]);
  return people;
}

/** How long to wait for the server before showing the copy stored in this browser. */
const SERVER_WAIT_MS = 2000;

/**
 * Resolves once the room has its content: from the server, or from the copy stored in this browser when the server
 * can't be reached. A room that was never opened here before always waits for the server.
 */
export function whenLoaded(room: Room): Promise<void> {
  const { provider } = room;
  const stored = new Promise<void>((resolve) => {
    const check = () => {
      if (!provider.stored?.synced) return;
      provider.off('stored', check);
      if (navigator.onLine) setTimeout(resolve, SERVER_WAIT_MS);
      else resolve();
    };
    provider.on('stored', check);
    check();
  });
  return Promise.race([whenSynced(room), stored]);
}

/** Refusals already handled in this page, by room. */
const refusals = new Set<string>();
export const REFUSED_NOTICE = 'titodocs-changes-refused';

/** The server didn't accept a change (e.g. access was lowered while offline), so this browser's copy is no longer right. */
async function onRefused(entry: Entry): Promise<void> {
  // A room that is refused again right after starting afresh is left alone, rather than reloading forever.
  let recent = 0;
  try {
    recent = Number(sessionStorage.getItem(`${REFUSED_NOTICE}:${entry.name}`) ?? 0);
  } catch {
    // The notice is optional when session storage is unavailable.
  }
  if (!entry.provider.pending || refusals.has(entry.name) || Date.now() - recent < 60_000) return;
  refusals.add(entry.name);
  let noticeStored = true;
  try {
    sessionStorage.setItem(`${REFUSED_NOTICE}:${entry.name}`, String(Date.now()));
    sessionStorage.setItem(REFUSED_NOTICE, '1');
  } catch {
    noticeStored = false;
  }
  await entry.provider.stored?.forget();
  if (!noticeStored) {
    try {
      window.alert("Some of your changes weren't saved, because your access to the file has changed.");
    } catch {
      // Reload even if the browser cannot show the warning.
    }
  }
  window.location.reload();
}

/** Sends changes that were made offline in files that aren't open now. */
export async function syncPendingRooms(): Promise<void> {
  for (const name of await pendingRooms()) {
    if (rooms.has(name)) continue;
    const { room, release } = acquireRoom(name);
    const { provider } = room;
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      provider.off('synced', done);
      provider.off('unsyncedChanges', done);
      provider.off('authenticationFailed', refused);
    };
    const done = () => {
      if (!provider.isSynced || provider.hasUnsyncedChanges) return;
      cleanup();
      release();
    };
    const refused = () => {
      cleanup();
      release();
    };
    provider.on('synced', done);
    provider.on('unsyncedChanges', done);
    provider.on('authenticationFailed', refused);
    done();
  }
}

/** Resolves once the room has loaded its content from the server. */
export function whenSynced(room: Room): Promise<void> {
  if (room.provider.isSynced) return Promise.resolve();
  return new Promise((resolve) => {
    const onSynced = ({ state }: { state: boolean }) => {
      if (!state) return;
      room.provider.off('synced', onSynced);
      resolve();
    };
    room.provider.on('synced', onSynced);
  });
}
