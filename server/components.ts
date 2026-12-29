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

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function replaceArray(live: Y.Doc, saved: Y.Doc, field: string): void {
  const target = live.getArray<unknown>(field);
  const source = saved.getArray<unknown>(field);
  if (equal(target.toJSON(), source.toJSON())) return;
  const copies = source.toArray().map((entry) => (entry instanceof Y.AbstractType ? entry.clone() : entry));
  target.delete(0, target.length);
  target.insert(0, copies);
}

/** Makes a live component's content the same as in a saved state. */
export function restoreComponent(live: Y.Doc, state: Uint8Array): void {
  const saved = new Y.Doc();
  Y.applyUpdate(saved, state);
  for (const field of [FIELDS_FIELD, ITEMS_FIELD]) replaceArray(live, saved, field);
  const target = live.getXmlFragment(RICH_FIELD);
  const source = saved.getXmlFragment(RICH_FIELD);
  if (target.toString() !== source.toString()) {
    const copies = source.toArray().map((node) => node.clone() as Y.XmlElement | Y.XmlText);
    target.delete(0, target.length);
    target.insert(0, copies);
  }
  saved.destroy();
}
