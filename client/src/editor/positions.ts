import type { EditorState } from '@tiptap/pm/state';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';

export type TrackedPosition = (state: EditorState) => number | null;

/**
 * Follows a position through everyone's edits while waiting for the server (a new file, an AI reply). Remote changes replace the
 * whole ProseMirror document, so the position is tied to the shared Yjs document instead.
 */
export function trackPosition(state: EditorState, pos: number): TrackedPosition {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding) return () => null;
  let relative: ReturnType<typeof absolutePositionToRelativePosition>;
  try {
    relative = absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping);
  } catch {
    return () => null;
  }
  return (current) => {
    const now = ySyncPluginKey.getState(current);
    if (!now?.binding) return null;
    try {
      const resolved = relativePositionToAbsolutePosition(now.doc, now.type, relative, now.binding.mapping);
      return resolved === null || resolved > current.doc.content.size ? null : resolved;
    } catch {
      return null;
    }
  };
}
