import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin, Selection } from '@tiptap/pm/state';
import type { ResolvedPos } from '@tiptap/pm/model';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { moveBlock, recordRestored } from '@shared/moves';

const BLOCK_MOVE = Symbol('block move');

/** The Yjs counterpart of the node around a position. Null if the two don't line up, which should not happen. */
function yParent(fragment: Y.XmlFragment, $pos: ResolvedPos): Y.XmlFragment | null {
  let type: Y.XmlFragment = fragment;
  for (let depth = 0; depth < $pos.depth; depth++) {
    const child = type.length === $pos.node(depth).childCount ? type.get($pos.index(depth)) : null;
    if (!(child instanceof Y.XmlElement) || child.nodeName !== $pos.node(depth + 1).type.name) return null;
    type = child;
  }
  return type.length === $pos.parent.childCount ? type : null;
}

const undoManagerOf = (view: EditorView) =>
  (yUndoPluginKey.getState(view.state) as { undoManager?: Y.UndoManager } | undefined)?.undoManager;

/** Records which blocks undo and redo bring back. Yjs calls the delete filter after restoring content, before deleting any. */
function watchUndo(undoManager: Y.UndoManager): () => void {
  const { deleteFilter } = undoManager;
  let last: Y.Transaction | null = null;
  undoManager.deleteFilter = (item) => {
    const transaction = undoManager.doc._transaction;
    if (transaction && transaction !== last) {
      last = transaction;
      recordRestored(transaction);
    }
    return deleteFilter(item);
  };
  return () => {
    undoManager.deleteFilter = deleteFilter;
  };
}

/**
 * Puts the cursor in the block at a position. Undo and redo bring back the cursor from before the change, but not the
 * selection of a whole block that dragging makes.
 */
function placeCursor(view: EditorView, position: number): void {
  const { doc, tr } = view.state;
  const block = doc.nodeAt(position);
  if (!block) return;
  view.dispatch(tr.setSelection(block.isAtom ? NodeSelection.create(doc, position) : Selection.near(doc.resolve(position + 1))));
}

/** Moves the dragged block. Returns false when it isn't a plain move of one block, which ProseMirror then handles. */
function dropBlock(view: EditorView, event: DragEvent, moved: boolean): boolean {
  const node = (view.dragging as { node?: NodeSelection } | null)?.node;
  const { state } = view;
  const fragment = (ySyncPluginKey.getState(state) as { type?: Y.XmlFragment } | undefined)?.type;
  if (!moved || !(node instanceof NodeSelection) || !node.node.isBlock || !fragment || !view.editable) return false;
  const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
  const target = at && dropPoint(state.doc, at.pos, node.content());
  if (target === null) return false;
  // Dropped where it was, or on itself.
  if (target >= node.from && target <= node.to) return true;

  const { $from } = node;
  const $to = state.doc.resolve(target);
  if ($to.parent.isTextblock || !$to.parent.canReplaceWith($to.index(), $to.index(), node.node.type)) return false;
  if ($from.parent !== $to.parent && !$from.parent.canReplace($from.index(), $from.index() + 1)) return false;
  const from = yParent(fragment, $from);
  const to = yParent(fragment, $to);
  if (!from || !to) return false;

  const undoManager = undoManagerOf(view);
  undoManager?.trackedOrigins.add(BLOCK_MOVE);
  undoManager?.stopCapturing();
  placeCursor(view, node.from);
  moveBlock(from, $from.index(), to, $to.index(), BLOCK_MOVE);
  undoManager?.stopCapturing();

  placeCursor(view, target > node.from ? target - node.node.nodeSize : target);
  view.focus();
  return true;
}

/** Drags blocks in a way that keeps what others type in them at the same time (see `shared/moves.ts`). */
export const BlockMove = Extension.create({
  name: 'blockMove',
  addProseMirrorPlugins: () => [
    new Plugin({
      props: { handleDrop: (view, event, _slice, moved) => dropBlock(view, event, moved) },
      view(view) {
        const undoManager = undoManagerOf(view);
        return { destroy: undoManager && watchUndo(undoManager) };
      },
    }),
  ],
});
