import * as Y from 'yjs';
import type { DB } from './db.ts';
import { createVersion, getFile } from './models.ts';
import { FIELDS_FIELD, ITEMS_FIELD, RICH_FIELD } from '../shared/types.ts';

/** Ids of the Loop components embedded in a page. */
export function componentIds(page: Y.Doc): string[] {
  const ids = new Set<string>();
  const visit = (node: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const id = child.nodeName === 'loopComponent' ? child.getAttribute('id') : null;
      if (typeof id === 'string' && id) ids.add(id);
      visit(child);
    }
  };
  visit(page.getXmlFragment(RICH_FIELD));
  return [...ids];
}

/** Records which components a page shows, for search and version history. */
export function trackPageComponents(db: DB, pageId: string, page: Y.Doc): void {
  db.prepare('DELETE FROM page_components WHERE page_id = ?').run(pageId);
  const insert = db.prepare(
    `INSERT INTO page_components (page_id, component_id) SELECT ?, id FROM files WHERE id = ? AND type = 'component'`,
  );
  for (const id of componentIds(page)) insert.run(pageId, id);
}

/** Saves a version of a file, with the content of the components on it when the file is a page. */
export function savePageVersion(
  db: DB,
  pageId: string,
  page: Y.Doc,
  getState: (name: string) => Uint8Array | null,
  options: Parameters<typeof createVersion>[3],
): string {
  const versionId = createVersion(db, pageId, Y.encodeStateAsUpdate(page), options);
  const insert = db.prepare('INSERT INTO version_components (version_id, component_id, title, state) VALUES (?, ?, ?, ?)');
  for (const id of componentIds(page)) {
    const component = getFile(db, id);
    if (component?.type !== 'component') continue;
    const state = getState(id) ?? Y.encodeStateAsUpdate(new Y.Doc());
    insert.run(versionId, id, component.title, state);
  }
  return versionId;
}

// Only retain a shared object when its full supported content can be compared safely.
function sameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Y.AbstractType || b instanceof Y.AbstractType) {
    if (!(a instanceof Y.AbstractType) || !(b instanceof Y.AbstractType) || a.constructor !== b.constructor) return false;
    if (a.constructor === Y.XmlElement) {
      const left = a as Y.XmlElement;
      const right = b as Y.XmlElement;
      return left.nodeName === right.nodeName && sameContent(left.getAttributes(), right.getAttributes())
        && sameContent(left.toArray(), right.toArray());
    }
    if (a.constructor === Y.XmlText) {
      const left = a as Y.XmlText;
      const right = b as Y.XmlText;
      return sameContent(left.getAttributes(), right.getAttributes()) && sameContent(left.toDelta(), right.toDelta());
    }
    if (a.constructor === Y.XmlFragment) {
      return sameContent((a as Y.XmlFragment).toArray(), (b as Y.XmlFragment).toArray());
    }
    if (a.constructor === Y.Text) return sameContent((a as Y.Text).toDelta(), (b as Y.Text).toDelta());
    if (a.constructor === Y.Map) {
      const left = a as Y.Map<unknown>;
      const right = b as Y.Map<unknown>;
      const keys = [...left.keys()];
      return keys.length === right.size && keys.every((key) => right.has(key) && sameContent(left.get(key), right.get(key)));
    }
    if (a.constructor === Y.Array) return sameContent((a as Y.Array<unknown>).toArray(), (b as Y.Array<unknown>).toArray());
    return false;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((value, i) => value === b[i]);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (Object.hasOwn(a, i) !== Object.hasOwn(b, i) || !sameContent(a[i], b[i])) return false;
    }
    return true;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object'
    && (Object.getPrototypeOf(a) === Object.prototype || Object.getPrototypeOf(a) === null)
    && (Object.getPrototypeOf(b) === Object.prototype || Object.getPrototypeOf(b) === null)) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
      && keys.every((key) => Object.hasOwn(right, key) && sameContent(left[key], right[key]));
  }
  return false;
}

function retainUnchanged<T>(
  target: Y.Array<T> | Y.XmlFragment,
  source: Y.Array<T> | Y.XmlFragment,
  copy: (value: T) => T,
): void {
  const current = target.toArray() as T[];
  const desired = source.toArray() as T[];
  const positions = new Map<string, number>();
  const idOf = (value: Y.AbstractType<unknown>): string | null => {
    const id = value._item?.id;
    return id ? `${id.client}:${id.clock}` : null;
  };
  current.forEach((value, index) => {
    if (value instanceof Y.AbstractType) {
      const id = idOf(value);
      if (id) positions.set(id, index);
    }
  });
  const matches: Array<[number, number]> = [];
  let last = -1;
  desired.forEach((value, index) => {
    if (!(value instanceof Y.AbstractType)) return;
    const id = idOf(value);
    const existing = id ? positions.get(id) : undefined;
    if (existing !== undefined && existing > last && sameContent(current[existing], value)) {
      matches.push([existing, index]);
      last = existing;
    }
  });
  matches.push([current.length, desired.length]);
  for (let i = matches.length - 1; i >= 0; i--) {
    const [endCurrent, endDesired] = matches[i];
    const [startCurrent, startDesired] = i ? matches[i - 1] : [-1, -1];
    const count = endCurrent - startCurrent - 1;
    const copies = desired.slice(startDesired + 1, endDesired).map(copy);
    if (count) target.delete(startCurrent + 1, count);
    if (copies.length) {
      if (target instanceof Y.Array) target.insert(startCurrent + 1, copies);
      else target.insert(startCurrent + 1, copies as (Y.XmlElement | Y.XmlText)[]);
    }
  }
}

function replaceArray(live: Y.Doc, saved: Y.Doc, field: string): void {
  const target = live.getArray<unknown>(field);
  const source = saved.getArray<unknown>(field);
  if (sameContent(target.toJSON(), source.toJSON())) return;
  retainUnchanged(target, source, (entry) => (entry instanceof Y.AbstractType ? entry.clone() : entry));
}

/** Makes a live component's content the same as in a saved state. */
export function restoreComponent(live: Y.Doc, state: Uint8Array): void {
  const saved = new Y.Doc();
  Y.applyUpdate(saved, state);
  for (const field of [FIELDS_FIELD, ITEMS_FIELD]) replaceArray(live, saved, field);
  const target = live.getXmlFragment(RICH_FIELD);
  const source = saved.getXmlFragment(RICH_FIELD);
  if (target.toString() !== source.toString()) {
    retainUnchanged<Y.XmlElement | Y.XmlText | Y.XmlHook>(target, source, (node) => node.clone());
  }
  saved.destroy();
}
