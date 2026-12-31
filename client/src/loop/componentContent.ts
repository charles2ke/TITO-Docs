import { getHTMLFromFragment, type Editor, type JSONContent } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import * as Y from 'yjs';
import type { ComponentType, VersionComponent } from '@shared/types';
import { api } from '../api';
import { acquireRoom, whenLoaded } from '../collab';
import { richContent } from '../editor/commands';
import { componentInfo } from './componentTypes';
import { componentLink } from './LoopComponentNode';
import { STATUSES } from './ProgressView';
import { formatDue } from './rows';
import { itemsOf, peopleIn, peopleMapOf, personOf, stringOf, textOf, type Item } from './yjs';

/** What a component shows, as ordinary document content. */
export type ComponentContents = Map<string, JSONContent[]>;

const LOAD_TIMEOUT_MS = 10_000;

const paragraph = (text: string, bold = false): JSONContent => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text, ...(bold && { marks: [{ type: 'bold' }] }) }] : [],
});

const table = (header: string[], rows: string[][]): JSONContent => ({
  type: 'table',
  content: [
    { type: 'tableRow', content: header.map((text) => ({ type: 'tableHeader', content: [paragraph(text)] })) },
    ...rows.map((row) => ({ type: 'tableRow', content: row.map((text) => ({ type: 'tableCell', content: [paragraph(text)] })) })),
  ],
});

const text = (item: Item, key = 'text'): string => textOf(item, key)?.toString() ?? '';
const person = (item: Item, key: string): string => personOf(item, key)?.name ?? '';
const due = (item: Item): string => {
  const value = stringOf(item, 'due');
  return value ? formatDue(value) : '';
};
const names = (item: Item, key: string): string[] => peopleIn(peopleMapOf(item, key)).map((entry) => entry.name);

function tasks(items: Item[]): JSONContent[] {
  const content = items.map((item) => {
    const details = [person(item, 'assignee'), due(item) && `due ${due(item)}`].filter(Boolean).join(', ');
    return {
      type: 'taskItem',
      attrs: { checked: item.get('done') === true },
      content: [paragraph(`${text(item)}${details && ` (${details})`}`)],
    };
  });
  return content.length ? [{ type: 'taskList', content }] : [paragraph('No tasks yet.')];
}

const progress = (items: Item[]): JSONContent[] => [
  table(
    ['Item', 'Status', 'Owner', 'Due', 'Notes'],
    items.map((item) => [
      text(item),
      (STATUSES.find((status) => status.id === item.get('status')) ?? STATUSES[0]).label,
      person(item, 'assignee'),
      due(item),
      text(item, 'notes'),
    ]),
  ),
];

const voting = (items: Item[]): JSONContent[] => [
  table(
    ['Idea', 'Description', 'Votes', 'Voters'],
    items.map((item) => {
      const voters = names(item, 'votes');
      return [text(item), text(item, 'description'), String(voters.length), voters.join(', ')];
    }),
  ),
];

function qna(items: Item[]): JSONContent[] {
  const content = items.flatMap((item): JSONContent[] => {
    const upvotes = names(item, 'upvotes').length;
    const details = [person(item, 'author'), upvotes && `${upvotes} upvote${upvotes === 1 ? '' : 's'}`, item.get('resolved') === true && 'resolved'];
    const answers = item.get('answers');
    const replies = answers instanceof Y.Array ? (answers as Y.Array<Item>).toArray() : [];
    return [
      paragraph(`${text(item)} (${details.filter(Boolean).join(', ')})`, true),
      ...(replies.length
        ? [
            {
              type: 'bulletList',
              content: replies.map((reply) => ({
                type: 'listItem',
                content: [paragraph(`${person(reply, 'author') || 'Unknown'}: ${text(reply)}`)],
              })),
            },
          ]
        : []),
    ];
  });
  return content.length ? content : [paragraph('No questions yet.')];
}

/** A component as ordinary document content: its name, then a list, table or text. */
export function componentContent(type: ComponentType, title: string, doc: Y.Doc): JSONContent[] {
  const items = itemsOf(doc).toArray();
  // A paragraph that nobody named reads as part of the page.
  const named = type !== 'rich' || title !== componentInfo(type).label;
  const heading: JSONContent[] = named && title ? [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: title }] }] : [];
  switch (type) {
    case 'tasks':
      return [...heading, ...tasks(items)];
    case 'progress':
      return [...heading, ...progress(items)];
    case 'voting':
      return [...heading, ...voting(items)];
    case 'qna':
      return [...heading, ...qna(items)];
    default:
      return [...heading, ...(richContent(doc)?.content ?? [])];
  }
}

/** Puts the content of components in their place; one whose content is missing becomes a link to it. */
export function expandComponents(doc: JSONContent, contents: ComponentContents): JSONContent {
  const expand = (node: JSONContent): JSONContent[] => {
    if (node.type !== 'loopComponent') return [node.content ? { ...node, content: node.content.flatMap(expand) } : node];
    const content = contents.get(String(node.attrs?.id));
    if (content) return content;
    const { href, label } = componentLink(node.attrs);
    return [{ type: 'paragraph', content: [{ type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] }] }];
  };
  return { ...doc, content: (doc.content ?? []).flatMap(expand) };
}

async function loadComponent(id: string): Promise<JSONContent[]> {
  const { file } = await api.getFile(id);
  if (file.type !== 'component') throw new Error('Not a component');
  const { room, release } = acquireRoom(id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The component did not load.')), LOAD_TIMEOUT_MS);
    });
    await Promise.race([whenLoaded(room), timeout]);
    return componentContent(file.componentType ?? 'rich', file.title, room.doc);
  } finally {
    clearTimeout(timer);
    release();
  }
}

/** The current content of every component on a page. Components that could not be opened are counted in `missing`. */
export async function loadComponents(page: PMNode): Promise<{ contents: ComponentContents; missing: number }> {
  const ids = new Set<string>();
  page.descendants((node) => {
    if (node.type.name === 'loopComponent' && node.attrs.id) ids.add(node.attrs.id as string);
  });
  const contents: ComponentContents = new Map();
  await Promise.all([...ids].map(async (id) => loadComponent(id).then((content) => contents.set(id, content), () => undefined)));
  return { contents, missing: ids.size - contents.size };
}

/** The content of components as saved with a version of a page. */
export function savedComponents(components: VersionComponent[]): ComponentContents {
  return new Map(
    components.map(({ id, type, title, state }) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Uint8Array.from(atob(state), (char) => char.charCodeAt(0)));
      const content = componentContent(type, title, doc);
      doc.destroy();
      return [id, content];
    }),
  );
}

/** HTML of document content, using the editor's own rendering. */
export function contentToHtml(editor: Editor, doc: JSONContent): { node: PMNode; html: string } {
  const node = editor.schema.nodeFromJSON(doc);
  return { node, html: getHTMLFromFragment(node.content, editor.schema) };
}
