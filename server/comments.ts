import { isDeepStrictEqual } from 'node:util';
import * as Y from 'yjs';
import { THREADS_FIELD } from '../shared/types.ts';

// The rules the app follows for comments (client/src/editor/comments.ts), checked again on the server so that a modified
// client cannot break them: people post as themselves, edit only their own comments, and delete their own (or anyone's,
// if they moderate). Anyone who may comment can resolve and reopen threads.

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const authorId = (value: unknown): unknown => (isObject(value) && isObject(value.author) ? value.author.id : undefined);
const isAuthor = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.id === 'string' &&
  value.id.length > 0 &&
  typeof value.name === 'string' &&
  typeof value.color === 'string';
const isReply = (value: unknown): value is Json =>
  isObject(value) &&
  typeof value.id === 'string' &&
  value.id.length > 0 &&
  isAuthor(value.author) &&
  typeof value.text === 'string' &&
  typeof value.createdAt === 'number' &&
  Number.isFinite(value.createdAt);
const repliesOf = (thread: Json): Json[] => thread.replies as Json[];

function validThreads(threads: Y.Map<unknown>): boolean {
  for (const [id, value] of threads) {
    if (!(value instanceof Y.Map)) return false;
    if (
      value.get('id') !== id ||
      !isAuthor(value.get('author')) ||
      typeof value.get('text') !== 'string' ||
      typeof value.get('createdAt') !== 'number' ||
      !Number.isFinite(value.get('createdAt')) ||
      typeof value.get('resolved') !== 'boolean'
    ) {
      return false;
    }
    const replies = value.get('replies');
    if (!(replies instanceof Y.Array)) return false;
    const replyIds = new Set<string>();
    for (const reply of replies.toArray()) {
      if (!isReply(reply)) return false;
      const replyId = reply.id as string;
      if (replyIds.has(replyId)) return false;
      replyIds.add(replyId);
    }
  }
  return true;
}

function snapshotThreads(threads: Y.Map<unknown>): Map<string, Json> {
  const snapshots = new Map<string, Json>();
  for (const [id, thread] of threads) snapshots.set(id, (thread as Y.Map<unknown>).toJSON() as Json);
  return snapshots;
}

function groupById(replies: Json[]): Map<string, Json[]> {
  const groups = new Map<string, Json[]>();
  for (const reply of replies) {
    const id = reply.id as string;
    groups.set(id, [...(groups.get(id) ?? []), reply]);
  }
  return groups;
}

function withoutText(reply: Json): Json {
  const { text: _text, ...fields } = reply;
  return fields;
}

function repliesAllowed(before: Json[], after: Json[], userId: string, moderator: boolean): boolean {
  const beforeById = groupById(before);
  const afterById = groupById(after);
  for (const [id, replies] of afterById) {
    if (replies.length > Math.max(1, beforeById.get(id)?.length ?? 0)) return false;
  }
  for (const [id, oldReplies] of beforeById) {
    const unmatched = [...(afterById.get(id) ?? [])];
    const removed: Json[] = [];
    for (const old of oldReplies) {
      const unchanged = unmatched.findIndex((reply) => isDeepStrictEqual(old, reply));
      if (unchanged !== -1) {
        unmatched.splice(unchanged, 1);
      } else {
        removed.push(old);
      }
    }
    const edits = Math.min(removed.length, unmatched.length);
    for (let index = 0; index < edits; index++) {
      if (authorId(removed[index]) !== userId || !isDeepStrictEqual(withoutText(removed[index]!), withoutText(unmatched[index]!))) {
        return false;
      }
    }
    if (removed.slice(edits).some((reply) => authorId(reply) !== userId && !moderator)) return false;
    unmatched.splice(0, edits);
    if (unmatched.some((reply) => authorId(reply) !== userId)) return false;
  }
  for (const [id, replies] of afterById) {
    if (!beforeById.has(id) && replies.some((reply) => authorId(reply) !== userId)) return false;
  }
  return true;
}

function threadChangeAllowed(before: Json, after: Json, userId: string, moderator: boolean): boolean {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    if (key === 'resolved') continue;
    if (key === 'text' && authorId(before) === userId) continue;
    if (key === 'replies' && repliesAllowed(repliesOf(before), repliesOf(after), userId, moderator)) continue;
    return false;
  }
  return true;
}

/** Whether applying `update` to a comments document only makes changes that `userId` is allowed to make. */
export function commentsUpdateAllowed(document: Y.Doc, update: Uint8Array, userId: string, moderator: boolean): boolean {
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
    const beforeThreads = copy.getMap(THREADS_FIELD);
    if (!validThreads(beforeThreads)) return false;
    const before = snapshotThreads(beforeThreads);
    Y.applyUpdate(copy, update);
    // Changes that depend on edits the server doesn't have yet (such as deletes of someone's next comment) would be
    // applied later, unchecked. The app only sends changes on top of what it got from the server, so refuse them.
    if (copy.store.pendingStructs || copy.store.pendingDs) return false;
    const afterThreads = copy.getMap(THREADS_FIELD);
    if (!validThreads(afterThreads)) return false;
    const after = snapshotThreads(afterThreads);

    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const old = before.get(id);
      const next = after.get(id);
      if (isDeepStrictEqual(old, next)) continue;
      if (!isObject(next)) {
        // A deleted thread (with its replies).
        if (authorId(old) !== userId && !moderator) return false;
      } else if (!isObject(old)) {
        // A new thread.
        if (authorId(next) !== userId || next.id !== id) return false;
        const replies = repliesOf(next);
        if (replies.some((reply) => authorId(reply) !== userId)) return false;
      } else if (!threadChangeAllowed(old, next, userId, moderator)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}
