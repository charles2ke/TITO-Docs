// View ▸ Markdown preview: the file rendered as Markdown, beside the editor, updated as anyone edits it.
import { useEffect, useRef, type MouseEvent } from 'react';
import type * as Y from 'yjs';

/** Markdown rendered to sanitized HTML: no scripts, event handlers, styles, frames or forms. */
export async function renderMarkdown(markdown: string): Promise<DocumentFragment> {
  const [{ marked }, { default: DOMPurify }] = await Promise.all([import('marked'), import('dompurify')]);
  const html = await marked.parse(markdown, { gfm: true, breaks: false });
  const fragment = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style'],
    RETURN_DOM_FRAGMENT: true,
  }) ?? document.createDocumentFragment();
  // Task list check boxes are shown, not ticked; other inputs (from raw HTML) are removed.
  for (const input of fragment.querySelectorAll('input')) {
    if (input.type === 'checkbox') input.disabled = true;
    else input.remove();
  }
  return fragment;
}

/** Waits this long after the last change before rendering again. */
const DELAY = 150;

interface MarkdownPreviewProps {
  ytext: Y.Text;
  /** Font size, in percent, like the editor's zoom. */
  zoom: number;
}

export function MarkdownPreview({ ytext, zoom }: MarkdownPreviewProps) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let version = 0;
    const render = async () => {
      const current = ++version;
      const fragment = await renderMarkdown(ytext.toString());
      if (current === version && host.current) host.current.replaceChildren(fragment);
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void render(), DELAY);
    };
    void render();
    ytext.observe(schedule);
    return () => {
      version++;
      clearTimeout(timer);
      ytext.unobserve(schedule);
    };
  }, [ytext]);

  // Links open in a new tab, so following one doesn't leave the editor.
  const onClick = (event: MouseEvent) => {
    const link = (event.target as Element).closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        // Not encoded.
      }
      if (id) host.current?.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView();
      return;
    }
    window.open(link.href, '_blank', 'noopener,noreferrer');
  };

  return (
    <section className="markdown-preview" aria-label="Markdown preview" data-testid="markdown-preview">
      <div className="markdown-preview-body" ref={host} style={{ fontSize: `${zoom}%` }} onClick={onClick} />
    </section>
  );
}
