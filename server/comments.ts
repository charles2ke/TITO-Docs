import { isDeepStrictEqual } from 'node:util';
import * as Y from 'yjs';
import { THREADS_FIELD } from '../shared/types.ts';

// The rules the app follows for comments (client/src/editor/comments.ts), checked again on the server so that a modified
// client cannot break them: people post as themselves, edit only their own comments, and delete their own (or anyone's,
// if they moderate). Anyone who may comment can resolve and reopen threads.

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const authorId = (value: unknown): unknown => (isObject(value) && isObject(value.author) ? value.author.id : undefined);
const repliesOf = (thread: Json): Json[] => (Array.isArray(thread.replies) ? thread.replies.filter(isObject) : []);

function countIds(replies: Json[]): Map<unknown, number> {
  const counts = new Map<unknown, number>();
  for (const reply of replies) counts.set(reply.id, (counts.get(reply.id) ?? 0) + 1);
  return counts;
}

function repliesAllowed(before: Json[], after: Json[], userId: string, moderator: boolean): boolean {
  const beforeById = new Map(before.map((reply) => [reply.id, reply]));
  const afterById = new Map(after.map((reply) => [reply.id, reply]));
  const beforeCounts = countIds(before);
  for (const [id, count] of countIds(after)) {
    if (count > Math.max(1, beforeCounts.get(id) ?? 0)) return false;
  }
  for (const [id, reply] of beforeById) {
    if (!afterById.has(id) && authorId(reply) !== userId && !moderator) return false;
  }
  for (const [id, reply] of afterById) {
    const old = beforeById.get(id);
    if (!old) {
      if (authorId(reply) !== userId) return false;
    } else if (!isDeepStrictEqual(old, reply)) {
      // Editing a reply replaces it with a copy that has new text.
      if (authorId(old) !== userId || !isDeepStrictEqual({ ...old, text: null }, { ...reply, text: null })) return false;
    }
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
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
  const before = copy.getMap(THREADS_FIELD).toJSON() as Json;
  try {
    Y.applyUpdate(copy, update);
  } catch {
    return false;
  }
  // Changes that depend on edits the server doesn't have yet (such as deletes of someone's next comment) would be
  // applied later, unchecked. The app only sends changes on top of what it got from the server, so refuse them.
  if (copy.store.pendingStructs || copy.store.pendingDs) {
    copy.destroy();
    return false;
  }
  const after = copy.getMap(THREADS_FIELD).toJSON() as Json;
  copy.destroy();

  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[id];
    const next = after[id];
    if (isDeepStrictEqual(old, next)) continue;
    if (!isObject(next)) {
      // A deleted thread (with its replies).
      if (authorId(old) !== userId && !moderator) return false;
    } else if (!isObject(old)) {
      // A new thread.
      if (old !== undefined || authorId(next) !== userId || next.id !== id) return false;
      if (repliesOf(next).some((reply) => authorId(reply) !== userId)) return false;
    } else if (!threadChangeAllowed(old, next, userId, moderator)) {
      return false;
    }
  }
  return true;
}
