import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getHTMLFromFragment, type Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { Sparkles } from 'lucide-react';
import {
  AI_MAX_PROMPT,
  AI_MAX_TEXT,
  AI_PROMPT_ACTIONS,
  AI_TEXT_ACTIONS,
  type AiAction,
  type AiProviderId,
  type AiProviderInfo,
} from '@shared/types';
import { api, errorMessage } from '../api';
import { Dialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { Spinner } from '../components/ui';
import { useLocalStorage } from '../lib/util';
import { trackPosition, type TrackedPosition } from './positions';

// ------------------------------------------------------------------ providers

let providers: AiProviderInfo[] | null = null;
let loading: Promise<AiProviderInfo[]> | null = null;

/** The AI providers set up on the server (loaded once; an empty list hides the assistant). */
export function loadAiProviders(): Promise<AiProviderInfo[]> {
  loading ??= api
    .aiProviders()
    .then((result) => (providers = result.providers))
    .catch(() => {
      loading = null;
      return [];
    });
  return loading;
}

/** Whether the assistant can be offered right now, for menus built without waiting. */
export const aiAvailable = (): boolean => !!providers?.length;

export function useAiProviders(): AiProviderInfo[] {
  const [list, setList] = useState<AiProviderInfo[]>(() => providers ?? []);
  useEffect(() => {
    let cancelled = false;
    void loadAiProviders().then((result) => {
      if (!cancelled) setList(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return list;
}

// ------------------------------------------------------------------ actions

interface ActionInfo {
  label: string;
  /** Label and placeholder of the instruction field, for actions that need one. */
  prompt?: { label: string; placeholder: string };
}

const ACTIONS: Record<AiAction, ActionInfo> = {
  write: { label: 'Write', prompt: { label: 'What should it write?', placeholder: 'An introduction about our new product' } },
  continue: { label: 'Continue writing' },
  summarize: { label: 'Summarize' },
  ask: { label: 'Ask a question', prompt: { label: 'Your question', placeholder: 'What are the next steps?' } },
  improve: { label: 'Improve writing' },
  fix: { label: 'Fix spelling and grammar' },
  shorten: { label: 'Make shorter' },
  expand: { label: 'Make longer' },
  translate: { label: 'Translate', prompt: { label: 'Into which language?', placeholder: 'Spanish' } },
  edit: { label: 'Change it…', prompt: { label: 'How should it change?', placeholder: 'Make it more formal, and remove the last sentence' } },
};

/** Create new text, read (answer about) the text, or update it. */
const ACTION_GROUPS: { label: string; actions: AiAction[] }[] = [
  { label: 'Create', actions: ['write', 'continue'] },
  { label: 'Read', actions: ['summarize', 'ask'] },
  { label: 'Update', actions: ['improve', 'fix', 'shorten', 'expand', 'translate', 'edit'] },
];

/** Answers (summaries and replies) go below the text; rewrites can replace it. */
const REWRITES: readonly AiAction[] = ['improve', 'fix', 'shorten', 'expand', 'translate', 'edit'];

/** The selection (or, without one, the whole document) as Markdown, so the assistant sees its formatting. */
async function toMarkdown(editor: Editor, trackedRange: { from: TrackedPosition; to: TrackedPosition } | null): Promise<string> {
  const { exportMarkdown } = await import('../docs/exporters');
  const state = editor.state;
  let range: { from: number; to: number } | null = null;
  if (trackedRange) {
    const from = trackedRange.from(state);
    const to = trackedRange.to(state);
    if (from === null || to === null || from >= to) throw new Error('The selected text has changed. Select it again.');
    range = { from, to };
  }
  const html = range ? getHTMLFromFragment(state.doc.slice(range.from, range.to).content, editor.schema) : editor.getHTML();
  return exportMarkdown(html).trim();
}

// ------------------------------------------------------------------ dialog

interface AiDialogProps {
  editor: Editor;
  onClose: () => void;
}

/** Asks the server's AI providers to write, summarize, answer about or rewrite the selection (or the whole document). */
export function AiDialog({ editor, onClose }: AiDialogProps) {
  const toast = useToast();
  const list = useAiProviders();
  const [storedProvider, setProvider] = useLocalStorage<AiProviderId | null>('ai-provider', null);
  const provider = list.find((item) => item.id === storedProvider) ?? list[0];

  // What the dialog works on is fixed when it opens; positions follow everyone's edits while waiting.
  const [target] = useState(() => {
    const { from, to, empty } = editor.state.selection;
    const $to = editor.state.doc.resolve(to);
    const below = $to.depth >= 1 ? $to.after(1) : to;
    const words = empty ? 0 : editor.state.doc.textBetween(from, to, ' ', ' ').split(/\s+/).filter(Boolean).length;
    return {
      empty: empty || words === 0,
      words,
      from,
      to,
      trackFrom: trackPosition(editor.state, from),
      trackTo: trackPosition(editor.state, to),
      trackBelow: trackPosition(editor.state, below),
    };
  });
  const [action, setAction] = useState<AiAction>(target.empty ? 'write' : 'improve');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ markdown: string; html: string; action: AiAction } | null>(null);
  const request = useRef(0);
  useEffect(
    () => () => {
      // Replies that arrive after the dialog closed are dropped.
      request.current++;
    },
    [],
  );

  const info = ACTIONS[action];
  const editable = editor.isEditable;
  // Without a selection, everything but "Write" works on the whole document.
  const sendsDocument = target.empty && action !== 'write';

  const generate = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!provider || busy) return;
    const id = ++request.current;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const trackedRange = !target.empty ? { from: target.trackFrom, to: target.trackTo } : null;
      const text = !target.empty ? await toMarkdown(editor, trackedRange) : sendsDocument ? await toMarkdown(editor, null) : '';
      if (text.length > AI_MAX_TEXT) throw new Error('The text is too long for the assistant. Select a part of it.');
      if (AI_TEXT_ACTIONS.includes(action) && !text) throw new Error('Write or select some text first.');
      const reply = await api.aiComplete({
        provider: provider.id,
        action,
        text: text || undefined,
        prompt: AI_PROMPT_ACTIONS.includes(action) ? prompt : undefined,
      });
      const { markdownToHtml } = await import('../docs/importers');
      const html = await markdownToHtml(reply.text, { untrustedAi: true });
      if (!new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim()) {
        throw new Error('The assistant’s reply had no usable content.');
      }
      const { exportMarkdown } = await import('../docs/exporters');
      if (id === request.current) setResult({ markdown: exportMarkdown(html), html, action });
    } catch (caught) {
      if (id === request.current) setError(errorMessage(caught));
    } finally {
      if (id === request.current) setBusy(false);
    }
  };

  /** Pastes the reply, so it takes the formatting of where it goes like pasted text does. */
  const apply = (mode: 'replace' | 'insert') => {
    if (!result || editor.isDestroyed || !editor.isEditable) return;
    const { state } = editor;
    if (mode === 'replace') {
      const from = target.trackFrom(state);
      const to = target.trackTo(state);
      if (from === null || to === null || from >= to) {
        setError('The selected text has changed. Insert the reply instead.');
        return;
      }
      editor.chain().focus().setTextSelection({ from, to }).run();
    } else if (target.empty) {
      const at = target.trackFrom(state) ?? state.doc.content.size;
      editor.chain().focus().setTextSelection(at).run();
    } else {
      // Below the selection, in a new paragraph after the block it ends in.
      const at = target.trackBelow(state) ?? state.doc.content.size;
      editor
        .chain()
        .focus()
        .insertContentAt(at, { type: 'paragraph' })
        .command(({ tr }) => {
          tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
          return true;
        })
        .run();
    }
    editor.view.pasteHTML(result.html);
    onClose();
  };

  const copy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.markdown);
      toast.show('Copied');
    } catch {
      toast.show('Your browser blocked access to the clipboard.');
    }
  };

  const scope = !target.empty
    ? `Uses the selected text (${target.words.toLocaleString()} ${target.words === 1 ? 'word' : 'words'}).`
    : sendsDocument
      ? 'Nothing is selected, so it uses the whole document.'
      : null;

  if (!provider) {
    return (
      <Dialog title="AI assistant" onClose={onClose}>
        <p className="dialog-message">No AI provider is set up on this server. Ask the server admin to add an OpenAI, Anthropic, Gemini or Microsoft 365 Copilot key.</p>
      </Dialog>
    );
  }

  return (
    <Dialog title="AI assistant" onClose={onClose} wide className="ai-dialog">
      <form className="form" onSubmit={generate} data-testid="ai-dialog">
        <div className="ai-options">
          <label className="field">
            <span>Assistant</span>
            <select value={provider.id} onChange={(event) => setProvider(event.target.value as AiProviderId)} data-testid="ai-provider">
              {list.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.model !== item.name ? ` (${item.model})` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Action</span>
            <select
              autoFocus
              value={action}
              onChange={(event) => {
                setAction(event.target.value as AiAction);
                setError('');
              }}
              data-testid="ai-action"
            >
              {ACTION_GROUPS.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.actions.map((value) => (
                    <option key={value} value={value}>
                      {ACTIONS[value].label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
        </div>
        {info.prompt && (
          <label className="field">
            <span>{info.prompt.label}</span>
            <textarea
              value={prompt}
              rows={action === 'translate' ? 1 : 3}
              maxLength={AI_MAX_PROMPT}
              required
              placeholder={info.prompt.placeholder}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              data-testid="ai-prompt"
            />
          </label>
        )}
        {scope && <p className="ai-scope">{scope}</p>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {busy && (
          <div className="ai-busy" role="status">
            <Spinner label="Waiting for the reply" /> Waiting for {provider.name}…
          </div>
        )}
        {result && (
          <section className="ai-result" aria-label="Reply">
            <div className="ai-result-text" data-testid="ai-result" dangerouslySetInnerHTML={{ __html: result.html }} />
            <p className="ai-disclaimer">Written by {provider.name}. AI can make mistakes: check it before you use it.</p>
          </section>
        )}
        <div className="dialog-actions">
          {result ? (
            <>
              <button type="button" className="btn" onClick={() => void copy()}>
                Copy
              </button>
              <button type="submit" className="btn" disabled={busy}>
                Try again
              </button>
              {editable && !target.empty && REWRITES.includes(result.action) && (
                <button type="button" className="btn btn-primary" onClick={() => apply('replace')} data-testid="ai-replace">
                  Replace selection
                </button>
              )}
              {editable && (
                <button
                  type="button"
                  className={`btn ${!target.empty && REWRITES.includes(result.action) ? '' : 'btn-primary'}`}
                  onClick={() => apply('insert')}
                  data-testid="ai-insert"
                >
                  {target.empty ? 'Insert' : 'Insert below'}
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy} data-testid="ai-generate">
                <Sparkles size={16} /> Generate
              </button>
            </>
          )}
        </div>
      </form>
    </Dialog>
  );
}
