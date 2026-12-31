import * as Y from 'yjs';

/**
 * Yjs has no move operation: moving a block means adding a copy and deleting the original, so what someone else typed
 * into the original at the same time would be deleted with it. Each move therefore records which part of the copy came
 * from which part of the original, and the server (which receives everyone's changes) uses that to carry over changes
 * the person moving the block had not seen.
 */
export const MOVES_FIELD = 'moves';

/** `[old client, old clock, new client, new clock, length]` */
type Run = [number, number, number, number, number];

export interface Move {
  at: number;
  runs: Run[];
  /** What the person moving the block had seen, by Yjs client. Removed once the server has handled the move. */
  seen?: Record<string, number>;
  /** Blocks that undo or redo brought back, rather than ones that were dragged. */
  restored?: boolean;
}

type Id = { client: number; clock: number };
type Parent = Y.XmlElement | Y.XmlFragment;
type AnyType = Y.AbstractType<unknown>;
type IsLive = (item: Y.Item) => boolean;

const MAX_RUNS_PER_MOVE = 10_000;
const MAX_UNITS_PER_MOVE = 1_000_000;
const MAX_SEEN_CLIENTS = 10_000;
const MAX_MOVES_PER_TRANSACTION = 1_000;
const MAX_UNITS_PER_TRANSACTION = 1_000_000;
const MAX_COPY_IDS = 10_000;
const MAX_COPY_INSPECTIONS = 100_000;
const MAX_CARRY_WORK = 1_000_000;
const live: IsLive = (item) => !item.deleted;
const typeOf = (item: Y.Item): AnyType | null => (item.content instanceof Y.ContentType ? (item.content.type as AnyType) : null);

function* itemsOf(type: AnyType): Generator<Y.Item> {
  for (let item = type._start; item; item = item.right) yield item;
}

function addRun(runs: Run[], [oldClient, oldClock, newClient, newClock, length]: Run): void {
  const last = runs[runs.length - 1];
  if (last && last[0] === oldClient && last[2] === newClient && last[1] + last[4] === oldClock && last[3] + last[4] === newClock) {
    last[4] += length;
  } else {
    runs.push([oldClient, oldClock, newClient, newClock, length]);
  }
}

/** Matches the content of two types with equal content, including everything below them. */
function matchContent(from: AnyType, to: AnyType, runs: Run[], isLive: IsLive = live): void {
  const old = [...itemsOf(from)].filter((item) => item.countable && isLive(item));
  const copy = [...itemsOf(to)].filter((item) => item.countable && !item.deleted);
  let i = 0;
  let j = 0;
  let oldAt = 0;
  let newAt = 0;
  while (i < old.length && j < copy.length) {
    const length = Math.min(old[i]!.length - oldAt, copy[j]!.length - newAt);
    addRun(runs, [old[i]!.id.client, old[i]!.id.clock + oldAt, copy[j]!.id.client, copy[j]!.id.clock + newAt, length]);
    const oldType = typeOf(old[i]!);
    const newType = typeOf(copy[j]!);
    if (oldType && newType) matchContent(oldType, newType, runs, isLive);
    oldAt += length;
    newAt += length;
    if (oldAt === old[i]!.length) [i, oldAt] = [i + 1, 0];
    if (newAt === copy[j]!.length) [j, newAt] = [j + 1, 0];
  }
}

/** Moves the block at `fromIndex` so that it comes before the block that is now at `toIndex` of `to`. */
export function moveBlock(from: Parent, fromIndex: number, to: Parent, toIndex: number, origin: unknown): void {
  const doc = from.doc;
  const block = from.get(fromIndex);
  if (!doc || !(block instanceof Y.XmlElement)) return;
  const seen = Object.fromEntries(Y.decodeStateVector(Y.encodeStateVector(doc)));
  doc.transact(() => {
    const copy = block.clone() as Y.XmlElement;
    to.insert(toIndex, [copy]);
    const { client, clock } = block._item!.id;
    const runs: Run[] = [[client, clock, copy._item!.id.client, copy._item!.id.clock, 1]];
    matchContent(block as AnyType, copy as AnyType, runs);
    from.delete(fromIndex + (from === to && toIndex <= fromIndex ? 1 : 0), 1);
    doc.getMap<Move>(MOVES_FIELD).set(`${copy._item!.id.client}:${copy._item!.id.clock}`, { at: Date.now(), runs, seen });
  }, origin);
}

/**
 * Undo and redo bring blocks back as new copies too. Call inside their transaction, after content has been restored, to
 * record where it went.
 */
export function recordRestored(transaction: Y.Transaction): void {
  const { doc, beforeState } = transaction;
  const isNew = ({ client, clock }: Id) => clock >= (beforeState.get(client) ?? 0);
  const own = doc.store.clients.get(doc.clientID) ?? [];
  let blocks = false;
  for (let i = own.length - 1; i >= 0 && isNew(own[i]!.id); i--) {
    const item = own[i]!;
    if (item instanceof Y.Item && typeOf(item) instanceof Y.XmlElement) blocks = true;
  }
  if (!blocks) return;
  const runs: Run[] = [];
  for (const structs of doc.store.clients.values()) {
    for (const item of structs) {
      if (item instanceof Y.Item && item.redone && isNew(item.redone) && item.parentSub === null) {
        addRun(runs, [item.id.client, item.id.clock, item.redone.client, item.redone.clock, item.length]);
      }
    }
  }
  if (!runs.length) return;
  const move: Move = { at: Date.now(), runs, seen: Object.fromEntries(beforeState), restored: true };
  doc.getMap<Move>(MOVES_FIELD).set(`${runs[0]![2]}:${runs[0]![3]}`, move);
}

// ------------------------------------------------------------------ server

const hasItem = (doc: Y.Doc, { client, clock }: Id): boolean => clock < Y.getState(doc.store, client);

/** The item with this ID, if it has not been garbage-collected. */
function itemAt(doc: Y.Doc, id: Id): Y.Item | null {
  if (!hasItem(doc, id)) return null;
  const item = Y.getItem(doc.store, Y.createID(id.client, id.clock)) as Y.Item | Y.GC;
  return item instanceof Y.Item ? item : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isUint = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Reads an untrusted move stored by a client, rejecting records that could create unbounded or bogus paths. */
function validMove(doc: Y.Doc, key: string, value: unknown): Move | null {
  if (!isRecord(value) || !isUint(value.at) || !Array.isArray(value.runs) || !value.runs.length) return null;
  if (value.runs.length > MAX_RUNS_PER_MOVE) return null;
  if (value.restored !== undefined && typeof value.restored !== 'boolean') return null;

  const runs: Run[] = [];
  const ranges = new Map<string, [number, number][]>();
  let units = 0;
  for (const valueRun of value.runs) {
    if (!Array.isArray(valueRun) || valueRun.length !== 5) return null;
    const [oldClient, oldClock, newClient, newClock, length] = valueRun;
    if (![oldClient, oldClock, newClient, newClock].every(isUint) || !isUint(length) || length === 0) return null;
    const oldEnd = oldClock + length;
    const newEnd = newClock + length;
    if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd)) return null;
    if (oldEnd > Y.getState(doc.store, oldClient) || newEnd > Y.getState(doc.store, newClient)) return null;
    units += length;
    if (!Number.isSafeInteger(units) || units > MAX_UNITS_PER_MOVE) return null;
    runs.push([oldClient, oldClock, newClient, newClock, length]);
    for (const [side, client, start, end] of [
      ['old', oldClient, oldClock, oldEnd],
      ['new', newClient, newClock, newEnd],
    ] as const) {
      const rangeKey = `${side}:${client}`;
      const entries = ranges.get(rangeKey) ?? [];
      entries.push([start, end]);
      ranges.set(rangeKey, entries);
    }
  }
  if (key !== `${runs[0]![2]}:${runs[0]![3]}`) return null;
  for (const entries of ranges.values()) {
    entries.sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < entries.length; index++) {
      if (entries[index]![0] < entries[index - 1]![1]) return null;
    }
  }

  let seen: Record<string, number> | undefined;
  if (value.seen !== undefined) {
    if (!isRecord(value.seen)) return null;
    const entries = Object.entries(value.seen);
    if (entries.length > MAX_SEEN_CLIENTS) return null;
    seen = {};
    for (const [name, clock] of entries) {
      const client = Number(name);
      if (!isUint(client) || String(client) !== name || !isUint(clock) || clock > Y.getState(doc.store, client)) return null;
      seen[name] = clock;
    }
  }
  return {
    at: value.at,
    runs,
    ...(seen ? { seen } : {}),
    ...(value.restored === true ? { restored: true } : {}),
  };
}

const isUnderDeleted = (type: AnyType): boolean => {
  for (let item = type._item; item; item = (item.parent as AnyType)._item) if (item.deleted) return true;
  return false;
};

class Mover {
  doc: Y.Doc;
  moves: Y.Map<Move>;
  changed = new Map<string, Move>();
  invalid = new Set<string>();
  validated = new Map<string, Move | null>();
  copyInspections = MAX_COPY_INSPECTIONS;

  constructor(doc: Y.Doc) {
    this.doc = doc;
    this.moves = doc.getMap<Move>(MOVES_FIELD);
  }

  read(key: string): Move | null {
    const changed = this.changed.get(key);
    if (changed) return changed;
    if (this.validated.has(key)) return this.validated.get(key) ?? null;
    const move = validMove(this.doc, key, this.moves.get(key));
    this.validated.set(key, move);
    if (!move) this.invalid.add(key);
    return move;
  }

  discard(key: string): void {
    this.changed.delete(key);
    this.validated.set(key, null);
    this.invalid.add(key);
  }

  /** How usable a place is: 2 for content that is there, 1 for content deleted from a block that is there. */
  private rank(id: Id): number {
    const item = itemAt(this.doc, id);
    if (!item) return 0;
    if (!item.deleted) return 2;
    return item.parent instanceof Y.AbstractType && !isUnderDeleted(item.parent as AnyType) ? 1 : 0;
  }

  /**
   * All other copies of moved content, nearest first, or only those made by the given moves. Moving a block, undoing that
   * and redoing it each make a new copy.
   */
  *copies(start: Id, keys?: Set<string>, excluded?: Set<string>): Generator<{ id: Id; key: string }> {
    const visited = new Set([`${start.client}:${start.clock}`]);
    const queue = [start];
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index]!;
      for (const key of this.moves.keys()) {
        if (this.copyInspections-- <= 0) return;
        if ((keys && !keys.has(key)) || excluded?.has(key)) continue;
        const move = this.read(key);
        if (!move) continue;
        const { runs } = move;
        for (const [oldClient, oldClock, newClient, newClock, length] of runs) {
          if (this.copyInspections-- <= 0) return;
          const found: Id[] = [];
          if (oldClient === id.client && oldClock <= id.clock && id.clock < oldClock + length) {
            found.push({ client: newClient, clock: newClock + id.clock - oldClock });
          }
          if (newClient === id.client && newClock <= id.clock && id.clock < newClock + length) {
            found.push({ client: oldClient, clock: oldClock + id.clock - newClock });
          }
          for (const copy of found) {
            const name = `${copy.client}:${copy.clock}`;
            if (visited.has(name)) continue;
            visited.add(name);
            if (visited.size > MAX_COPY_IDS) return;
            queue.push(copy);
            yield { id: copy, key };
          }
        }
      }
    }
  }

  /** Where moved content is now, and the move that recorded it. Null if it has not moved. */
  find(start: Id, keys?: Set<string>): { id: Id; key: string } | null {
    let rank = this.rank(start);
    let best: { id: Id; key: string } | null = null;
    if (rank === 2) return null;
    for (const copy of this.copies(start, keys)) {
      const copyRank = this.rank(copy.id);
      if (copyRank > rank) [best, rank] = [copy, copyRank];
      if (rank === 2) break;
    }
    return best;
  }

  addRuns(key: string, runs: Run[]): void {
    const current = this.read(key);
    if (!current) return;
    const move: Move = { ...current, runs: current.runs.map((run) => [...run] as Run) };
    for (const run of runs) addRun(move.runs, run);
    const checked = validMove(this.doc, key, move);
    if (!checked) return;
    this.changed.set(key, checked);
  }

  /** The type and index just before or after a unit of content. */
  position(id: Id, side: 'before' | 'after'): { type: AnyType; index: number } | null {
    const item = itemAt(this.doc, id);
    if (!item || !(item.parent instanceof Y.AbstractType) || isUnderDeleted(item.parent as AnyType)) return null;
    let index = 0;
    for (const other of itemsOf(item.parent as AnyType)) {
      if (other === item) {
        if (!item.deleted && item.countable) index += id.clock - item.id.clock + (side === 'after' ? 1 : 0);
        break;
      }
      if (!other.deleted && other.countable) index += other.length;
    }
    return { type: item.parent as AnyType, index };
  }

  typeAt(id: Id): AnyType | null {
    const item = itemAt(this.doc, id);
    const type = item && !item.deleted ? typeOf(item) : null;
    return type && !isUnderDeleted(type) ? type : null;
  }

  insertText(type: AnyType, index: number, text: string, attributes: Record<string, unknown> | undefined): Id | null {
    if (!(type instanceof Y.XmlText)) return null;
    type.insert(index, text, attributes && { ...attributes });
    return unitAt(type as AnyType, index);
  }

  insertElement(type: AnyType, index: number, element: Y.XmlElement | Y.XmlText): Id | null {
    if (!(type instanceof Y.XmlFragment)) return null;
    type.insert(index, [element]);
    return element._item!.id;
  }

  save(): void {
    for (const key of this.invalid) this.moves.delete(key);
    for (const [key, move] of this.changed) if (!this.invalid.has(key)) this.moves.set(key, move);
  }
}

class WorkBudget {
  remaining: number;

  constructor(remaining = MAX_CARRY_WORK) {
    this.remaining = remaining;
  }

  take(amount = 1): boolean {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > this.remaining) {
      this.remaining = 0;
      return false;
    }
    this.remaining -= amount;
    return true;
  }
}

function unitAt(type: AnyType, index: number): Id | null {
  let left = index;
  for (const item of itemsOf(type)) {
    if (item.deleted || !item.countable) continue;
    if (left < item.length) return { client: item.id.client, clock: item.id.clock + left };
    left -= item.length;
  }
  return null;
}

function applyFormat(attributes: Record<string, unknown>, { key, value }: Y.ContentFormat): void {
  if (value === null) delete attributes[key];
  else attributes[key] = value;
}

/** The formatting that applies to text inserted at an index. */
function attributesAt(type: AnyType, index: number): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  let left = index;
  for (const item of itemsOf(type)) {
    if (left <= 0) break;
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentFormat) applyFormat(attributes, item.content);
    else if (item.countable) left -= item.length;
  }
  return attributes;
}

/** Copies a type including content that `isLive` accepts, even though it has just been deleted. */
function copyType(type: AnyType, isLive: IsLive, budget: WorkBudget): Y.XmlElement | Y.XmlText | null {
  if (type instanceof Y.XmlText) {
    const copy = new Y.XmlText();
    const delta: { insert: string; attributes: Record<string, unknown> }[] = [];
    const attributes: Record<string, unknown> = {};
    for (const item of itemsOf(type as AnyType)) {
      if (!isLive(item)) continue;
      if (!budget.take(item.countable ? item.length : 1)) return null;
      if (item.content instanceof Y.ContentFormat) applyFormat(attributes, item.content);
      else if (item.content instanceof Y.ContentString) delta.push({ insert: item.content.str, attributes: { ...attributes } });
    }
    copy.applyDelta(delta);
    return copy;
  }
  if (!(type instanceof Y.XmlElement)) return null;
  const copy = new Y.XmlElement(type.nodeName);
  for (const [key, item] of type._map) if (isLive(item)) copy.setAttribute(key, item.content.getContent()[item.length - 1]);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  for (const item of itemsOf(type as AnyType)) {
    if (!budget.take()) return null;
    const child = isLive(item) ? typeOf(item) : null;
    const childCopy = child && copyType(child, isLive, budget);
    if (childCopy) children.push(childCopy);
  }
  copy.insert(0, children);
  return copy;
}

/** Carries over what others had already changed in blocks that this transaction moved. */
function applyNewMoves(mover: Mover, transaction: Y.Transaction): void {
  const { doc } = mover;
  const keys: string[] = [];
  for (const key of transaction.changed.get(mover.moves as never) ?? []) {
    if (key === null) continue;
    if (keys.length < MAX_MOVES_PER_TRANSACTION) keys.push(key);
    else mover.discard(key);
  }
  // Content that was there until this transaction.
  const wasLive: IsLive = (item) => !item.deleted || Y.isDeleted(transaction.deleteSet, item.id);
  const seenBySource = new Map<string, Move['seen'] | Map<number, number>>();
  const seenClients = new Set<number>();
  const thisUpdate = new Set(keys);
  const isLive = (id: Id) => itemAt(doc, id)?.deleted === false;
  const movedBefore = (id: Id) => [...mover.copies(id, undefined, thisUpdate)].some((copy) => isLive(copy.id));
  const twice: Id[] = [];
  let units = 0;
  for (const key of keys) {
    const move = mover.read(key);
    if (!move?.seen) continue;
    const nextUnits = units + move.runs.reduce((sum, run) => sum + run[4], 0);
    const newRanges = move.runs.every(
      ([, , client, clock, length]) => clock >= (transaction.beforeState.get(client) ?? 0) && clock + length <= Y.getState(doc.store, client),
    );
    if (nextUnits > MAX_UNITS_PER_TRANSACTION || !newRanges) {
      mover.discard(key);
      continue;
    }
    const seenEntries = Object.entries(move.seen);
    const extraSeen = seenEntries.reduce((count, [client]) => count + (seenClients.has(+client) ? 0 : 1), 0);
    if (seenClients.size + extraSeen > MAX_SEEN_CLIENTS) {
      mover.discard(key);
      continue;
    }
    units = nextUnits;
    for (const [client] of seenEntries) seenClients.add(+client);
    for (const [oldClient, oldClock] of move.runs) {
      const sourceKey = `${oldClient}:${oldClock}`;
      const previousSeen = seenBySource.get(sourceKey);
      if (!previousSeen) {
        seenBySource.set(sourceKey, move.seen);
      } else {
        const previousEntries =
          previousSeen instanceof Map
            ? previousSeen
            : new Map(Object.entries(previousSeen).map(([client, clock]) => [+client, clock]));
        const mergedSeen = new Map<number, number>();
        for (const [client, previousClock] of previousEntries) {
          const currentClock = move.seen[`${client}`] ?? 0;
          const clock = Math.min(previousClock, currentClock);
          if (clock > 0) mergedSeen.set(client, clock);
        }
        seenBySource.set(sourceKey, mergedSeen);
      }
    }
    const runs = move.runs.map((run) => [...run] as Run);
    mover.changed.set(key, { at: move.at, runs: move.runs.map((run) => [...run] as Run) });
    // What undo restores was deleted before, by definition.
    if (move.restored) continue;
    const [blockClient, blockClock, copyClient, copyClock] = runs[0]!;
    if (movedBefore({ client: blockClient, clock: blockClock })) twice.push({ client: copyClient, clock: copyClock });

    for (const [client, clock, newClient, newClock, length] of runs) {
      for (let at = clock; at < clock + length; ) {
        const item = itemAt(doc, { client, clock: at });
        if (!item) break;
        const end = Math.min(clock + length, item.id.clock + item.length);
        // Deleted by someone else before the block was moved.
        if (item.deleted && !wasLive(item)) {
          for (let unit = at; unit < end; unit++) {
            if (movedBefore({ client, clock: unit })) continue;
            const copy = { client: newClient, clock: newClock + unit - clock };
            const now = mover.find(copy, thisUpdate)?.id ?? copy;
            const target = itemAt(doc, now);
            const place = target && !target.deleted ? mover.position(now, 'before') : null;
            if (place) (place.type as Y.XmlText).delete(place.index, 1);
          }
        }
        at = end;
      }
    }
  }
  if (!mover.changed.size) return;
  /**
   * How much of an item the person moving the block had seen. The rest was added by others before this transaction. Yjs
   * joins what someone types in a row into one item, so this can be part of it.
   */
  const seenLength = (item: Y.Item, seen: NonNullable<Move['seen']> | Map<number, number>) => {
    const clock =
      seen instanceof Map ? seen.get(item.id.client) ?? 0 : seen[`${item.id.client}`] ?? 0;
    return item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)
      ? item.length
      : Math.min(item.length, Math.max(0, clock - item.id.clock));
  };

  const budget = new WorkBudget();
  const visit = (type: AnyType, seen: NonNullable<Move['seen']> | Map<number, number>): boolean => {
    let left: Id | null = null;
    const attributes: Record<string, unknown> = {};
    for (const item of itemsOf(type)) {
      if (!wasLive(item)) continue;
      if (!budget.take()) return false;
      if (item.content instanceof Y.ContentFormat) {
        applyFormat(attributes, item.content);
        continue;
      }
      if (!item.countable) continue;
      const last = { client: item.id.client, clock: item.id.clock + item.length - 1 };
      const child = typeOf(item);
      const skip = seenLength(item, seen);
      if (skip < item.length && !mover.find(last)) {
        const start = item.id.clock + skip;
        if (!budget.take(item.length - skip)) return false;
        if (skip > 0) left = { client: item.id.client, clock: start - 1 };
        const anchor = left && mover.find(left);
        const parent: Id | undefined = type._item?.id;
        const place = anchor ? mover.position(anchor.id, 'after') : null;
        const parentNow = parent && mover.find(parent);
        const parentType = parentNow && mover.typeAt(parentNow.id);
        const to = place ?? (parentType ? { type: parentType, index: 0 } : null);
        if (to) {
          let id: Id | null = null;
          const added: Run[] = [];
          if (item.content instanceof Y.ContentString) {
            id = mover.insertText(to.type, to.index, item.content.str.slice(skip), attributes);
            if (id) added.push([item.id.client, start, id.client, id.clock, item.length - skip]);
          } else if (child) {
            const copy = copyType(child, wasLive, budget);
            id = copy && mover.insertElement(to.type, to.index, copy);
            if (id) {
              added.push([item.id.client, item.id.clock, id.client, id.clock, 1]);
              matchContent(child, copy as AnyType, added, wasLive);
            }
          }
          if (added.length) mover.addRuns((anchor ?? parentNow)!.key, added);
        }
      } else if (child) {
        const childSeen = seenBySource.get(`${item.id.client}:${item.id.clock}`) ?? seen;
        if (!visit(child, childSeen)) return false;
      }
      left = last;
    }
    return true;
  };
  const removed: AnyType[] = [];
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => {
    const type = item instanceof Y.Item ? typeOf(item) : null;
    const parent = item instanceof Y.Item ? (item.parent as AnyType)._item : null;
    if (type && !(parent && Y.isDeleted(transaction.deleteSet, parent.id))) removed.push(type);
  });
  for (const type of removed) {
    if (!budget.take()) break;
    const seen = seenBySource.get(`${type._item!.id.client}:${type._item!.id.clock}`);
    if (seen && mover.find(type._item!.id) && !visit(type, seen)) break;
  }

  // Two people moved the same block. The first move wins, unless that would lose something only the second copy has.
  const isElsewhere = (type: AnyType): boolean => {
    for (const item of itemsOf(type)) {
      if (!budget.take()) return false;
      if (item.deleted || !item.countable) continue;
      const child = typeOf(item);
      if (child && !isElsewhere(child)) return false;
      if (!budget.take(item.length)) return false;
      for (let unit = 0; unit < item.length; unit++) {
        const id = { client: item.id.client, clock: item.id.clock + unit };
        if (![...mover.copies(id)].some(({ id: copy }) => isLive(copy) || copy.clock < (transaction.beforeState.get(copy.client) ?? 0))) {
          return false;
        }
      }
    }
    return true;
  };
  for (const copy of twice) {
    const id = mover.find(copy, thisUpdate)?.id ?? copy;
    const type = mover.typeAt(id);
    const place = type && isElsewhere(type) ? mover.position(id, 'before') : null;
    if (place) (place.type as Y.XmlFragment).delete(place.index, 1);
  }
}

export interface LateChanges {
  structs: Y.Item[];
  deleted: ReturnType<typeof Y.createDeleteSet>;
}

/** The new content in an update, which has to be read before Yjs drops what was added to deleted blocks. */
export function readLateChanges(doc: Y.Doc, update: Uint8Array): LateChanges | null {
  if (doc.getMap(MOVES_FIELD).size === 0) return null;
  const { structs, ds } = Y.decodeUpdate(update);
  const items = structs.filter((item): item is Y.Item => item instanceof Y.Item && item.id.clock + item.length > Y.getState(doc.store, item.id.client));
  return items.length ? { structs: items, deleted: ds } : null;
}

/** Carries over changes that arrived after the block they were made in had been moved. */
function applyLateChanges(mover: Mover, { structs, deleted }: LateChanges, before: Map<number, number>): void {
  const formats = new Map<string, { place: Id; side: 'after' | 'before' | 'inside'; key: string; attributes: Record<string, unknown> }>();
  const name = ({ client, clock }: Id) => `${client}:${clock}`;
  const budget = new WorkBudget();
  let waiting = structs;
  for (let progress = true; progress && waiting.length; ) {
    progress = false;
    const later: Y.Item[] = [];
    for (const item of waiting) {
      if (!budget.take()) return;
      const offset = Math.max(0, (before.get(item.id.client) ?? 0) - item.id.clock);
      const arrived = itemAt(mover.doc, { client: item.id.client, clock: item.id.clock + offset });
      // Next to a moved block rather than in one.
      if (arrived?.parent instanceof Y.AbstractType && !isUnderDeleted(arrived.parent as AnyType)) continue;
      const parentId = item.parent instanceof Y.ID ? item.parent : null;
      if (item.parentSub !== null) {
        const parent = parentId;
        const target = parent && mover.find(parent);
        const type = target && mover.typeAt(target.id);
        if (type instanceof Y.XmlElement && item.countable) type.setAttribute(item.parentSub, item.content.getContent()[item.length - 1]);
        if (!type) later.push(item);
        else progress = true;
        continue;
      }
      const origin: Id | null = offset > 0 ? { client: item.id.client, clock: item.id.clock + offset - 1 } : item.origin;
      const format = origin && formats.get(name(origin));
      const left = !format && origin ? mover.find(origin) : null;
      const right = !format && !left && item.rightOrigin ? mover.find(item.rightOrigin) : null;
      const inside = !format && !left && !right && parentId ? mover.find(parentId) : null;
      const anchor = format
        ? { id: format.place, key: format.key, side: format.side }
        : left
          ? { ...left, side: 'after' as const }
          : right
            ? { ...right, side: 'before' as const }
            : inside && { ...inside, side: 'inside' as const };
      if (!anchor) {
        later.push(item);
        continue;
      }
      progress = true;
      const parentType = anchor.side === 'inside' ? mover.typeAt(anchor.id) : null;
      const place = anchor.side === 'inside' ? parentType && { type: parentType, index: 0 } : mover.position(anchor.id, anchor.side);
      if (!place) continue;
      if (item.content instanceof Y.ContentFormat) {
        const attributes = { ...(format ? format.attributes : attributesAt(place.type, place.index)) };
        applyFormat(attributes, item.content);
        formats.set(name(item.id), { place: anchor.id, side: anchor.side, key: anchor.key, attributes });
      } else if (item.content instanceof Y.ContentString) {
        let { index } = place;
        if (!budget.take(item.length - offset)) return;
        const attributes = format?.attributes ?? attributesAt(place.type, place.index);
        let unit = offset;
        while (unit < item.length) {
          const id = Y.createID(item.id.client, item.id.clock + unit);
          if (Y.isDeleted(deleted, id)) {
            unit++;
            continue;
          }
          const start = unit;
          while (unit < item.length && !Y.isDeleted(deleted, Y.createID(item.id.client, item.id.clock + unit))) unit++;
          let text = item.content.str.slice(start, unit);
          // Match Yjs's replacement of a surrogate pair split by a deletion or an already-integrated prefix.
          if (start > 0 && /[\uD800-\uDBFF]/.test(item.content.str[start - 1]!) && /[\uDC00-\uDFFF]/.test(text[0]!)) {
            text = `\uFFFD${text.slice(1)}`;
          }
          if (unit < item.length && /[\uD800-\uDBFF]/.test(text[text.length - 1]!) && /[\uDC00-\uDFFF]/.test(item.content.str[unit]!)) {
            text = `${text.slice(0, -1)}\uFFFD`;
          }
          const added = mover.insertText(place.type, index, text, attributes);
          if (added) {
            mover.addRuns(anchor.key, [[item.id.client, item.id.clock + start, added.client, added.clock, text.length]]);
          }
          index += text.length;
        }
      } else {
        const type = typeOf(item);
        if (!type || Y.isDeleted(deleted, item.id)) continue;
        const copy = type instanceof Y.XmlText ? new Y.XmlText() : type instanceof Y.XmlElement ? new Y.XmlElement(type.nodeName) : null;
        const added = copy && mover.insertElement(place.type, place.index, copy);
        if (added) mover.addRuns(anchor.key, [[item.id.client, item.id.clock, added.client, added.clock, 1]]);
      }
    }
    waiting = later;
  }
}

/** Call after each transaction on the server, before Yjs discards deleted content (`afterTransaction` is early enough). */
export function carryOverMoves(transaction: Y.Transaction, late: LateChanges | null): void {
  const { doc } = transaction;
  const moves = doc.getMap<Move>(MOVES_FIELD);
  const moved = [...(transaction.changed.get(moves as never) ?? [])].some((key) => key !== null);
  if (!moved && !late) return;
  doc.transact(() => {
    const mover = new Mover(doc);
    if (late) applyLateChanges(mover, late, transaction.beforeState);
    if (moved) applyNewMoves(mover, transaction);
    mover.save();
  }, { source: 'local' });
}
