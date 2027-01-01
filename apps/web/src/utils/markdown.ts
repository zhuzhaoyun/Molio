/**
 * Lightweight Markdown renderer for chat messages.
 *
 * Handles: paragraphs, code blocks, inline code, bold, italic, links, lists,
 * headers, blockquotes, tables, horizontal rules, wiki-links.
 *
 * For rich Markdown rendering (KaTeX, Mermaid, code highlighting, etc.),
 * the Knowledge Base uses the full doocs/md pipeline via MdRenderer.
 */

// Limit the chat projection to flat fractions. Keep products and sums grouped
// when flattening the fraction bar, including a following power or factor.
function plainFractions(expr: string): string {
  const term = (s: string) => /^(?:\d+(?:\.\d+)?|[a-zA-Z]²?)$/.test(s) ? s : '(' + s + ')';
  return expr.replace(/\\[dt]?frac(?:\s*\{([^{}]+)\}\s*\{([^{}]+)\}|(\d)(\d)(?!\d))/g,
    (raw, top, bottom, a, b, offset) => {
      const before = expr.slice(0, offset).trimEnd();
      const after = expr.slice(offset + raw.length).trimStart();
      const numerator = (top ?? a).trim();
      const denominator = (bottom ?? b).trim();
      // Mixed numbers and adjacent numeric factors need a real fraction bar.
      if (!numerator || !denominator || /[\d.]$/.test(before) || /^[\d.\\]/.test(after)) return raw;
      const fraction = term(numerator) + '/' + term(denominator);
      return /[a-zA-ZΔ²)/]$/.test(before) || /^[a-zA-ZΔ²(]/.test(after) ? '(' + fraction + ')' : fraction;
    });
}

type ComplexMath = (raw: string, expr: string, display: boolean) => string;

/** Plain text by default. Unsupported expressions stay intact for the optional chat renderer. */
export function plainAlgebra(text: string, complexMath?: ComplexMath): string {
  return text.replace(/\\\((.{1,180}?)\\\)|\\\[([\s\S]{1,180}?)\\\]|(?<![\\$\w])\$([^$\s]{1,100})\$(?![$\w])/g,
    (raw, inline, display, dollar) => {
      const expr: string = (inline ?? display ?? dollar).trim();
      if (dollar && !/[abcxy]/.test(expr)) return raw;
      const simple = expr.replace(/\^(?:2(?!\d|\.\d)|\{2\})/g, '²')
        .replace(/\\Delta\b/g, 'Δ').replace(/\\pm\b/g, '±')
        .replace(/\\approx(?![A-Za-z])/g, '≈')
        .replace(/\\leq?\b/g, '≤').replace(/\\geq?\b/g, '≥')
        .replace(/\\times\b/g, '×').replace(/\\ne(?:q)?\b/g, '≠');
      const result = plainFractions(simple).replace(/(^|[=≈]\s*)\\boxed\s*\{([^{}]+)\}$/, '$1$2');
      if (/^(?:[a-zA-Z0-9²Δ±≈≤≥×≠+−=><|(),、，. \/-]|&[lg]t;)+$/.test(result)) return result;
      return !dollar && complexMath ? complexMath(raw, expr, display != null) : raw;
    });
}

/**
 * Render Markdown text to HTML.
 */
export function renderMarkdown(text: string, complexMath?: ComplexMath): string {
  if (!text) return '';

  // Escape HTML
  let html = escapeHtml(text);

  // Fenced code blocks (MUST run before strikethrough to prevent ~~ inside
  // code blocks from being rendered as <del>)
  html = html.replace(/```([\w][\w-]*)?\n([\s\S]*?)```/g, (_m, _lang, code) => {
    return `<pre><code>${code.trim()}</code></pre>`;
  });

  // Inline code
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');

  // Protect code spans/blocks from inline transforms (wikilinks, links,
  // bold, …). Content inside <code>/<pre> must render verbatim — a path or
  // `[[wikilink]]` written inside backticks is code, not a navigable link.
  // Restored after those transforms run, just before paragraph wrapping.
  const codeStore: string[] = [];
  html = html.replace(
    /<pre><code>[\s\S]*?<\/code><\/pre>|<code>[^<]*<\/code>/g,
    (m) => {
      const i = codeStore.length;
      codeStore.push(m);
      return `@@${i}@@`;
    },
  );

  // Strikethrough (after code blocks, before bold/italic to avoid ** conflict)
  html = html.replace(/~~(.+?)~~/g, '<del>$1</del>');

  // Headers (longest marker first — `### ` must not see `####` etc.)
  html = html.replace(/^###### (.+)$/gm, '<h6>$1</h6>');
  html = html.replace(/^##### (.+)$/gm, '<h5>$1</h5>');
  html = html.replace(/^#### (.+)$/gm, '<h4>$1</h4>');
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Bold and italic
  html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

  // Wiki-links: [[Page Name]] or [[Page Name|display text]]
  // data-file-path stores the raw path for click-navigation.
  // Skip directory paths (ending with /) — they are not files.
  // path is inserted into a double-quoted attribute, so it must be
  // attribute-escaped — escapeHtml (run above) does NOT escape quotes, so a
  // value like `file" onmouseover="alert(1)` would otherwise break out of the
  // attribute and inject an event handler (output is rendered via
  // dangerouslySetInnerHTML).
  html = html.replace(
    /\[\[([^\]|]+)\|([^\]]+)\]\]/g,
    (_m: string, path: string, display: string) =>
      path.endsWith('/') ? display : `<a class="kb-wiki-link" data-file-path="${escapeAttr(path.trim())}">${display}</a>`
  );
  html = html.replace(
    /\[\[([^\]]+)\]\]/g,
    (_m: string, path: string) =>
      path.endsWith('/') ? path : `<a class="kb-wiki-link" data-file-path="${escapeAttr(path.trim())}">${path}</a>`
  );

  // Images and standard links. A leading "!" marks an image. URLs with a
  // scheme (http/https/ftp/mailto/tel) open in a new tab; anything else is a
  // local vault path, rendered as a kb-wiki-link so the click navigates inside
  // the KB instead of opening a broken browser tab on a relative URL.
  html = html.replace(/!?\[([^\]]+)\]\(([^)]+)\)/g, (_m, text, url) => {
    const safeUrl = escapeAttr(url.trim());
    if (_m.startsWith('!')) {
      return `<img src="${safeUrl}" alt="${escapeAttr(text)}" />`;
    }
    if (/^(https?:|ftp:|mailto:|tel:)/i.test(url)) {
      return `<a href="${safeUrl}" target="_blank" rel="noopener">${text}</a>`;
    }
    return `<a class="kb-wiki-link" data-file-path="${safeUrl}">${text}</a>`;
  });

  // Blockquotes
  html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');

  // Task lists (MUST run before generic unordered list to prevent - [x] from
  // being captured as a plain list item)
  html = html.replace(/^- \[x\] (.+)$/gm, '<li class="task-list-item"><input type="checkbox" class="md-task-checkbox" checked disabled>$1</li>');
  html = html.replace(/^- \[ \] (.+)$/gm, '<li class="task-list-item"><input type="checkbox" class="md-task-checkbox" disabled>$1</li>');

  // Ordered lists
  html = html.replace(/^\d+\. (.+)$/gm, '<li>$1</li>');

  // Unordered lists (generic — runs after specific patterns like task lists)
  html = html.replace(/^- (.+)$/gm, '<li>$1</li>');
  html = html.replace(/(<li>.*<\/li>\n?)+/g, (match) => `<ul>${match}</ul>`);

  // Horizontal rules
  html = html.replace(/^---$/gm, '<hr>');

  // Tables (basic)
  html = html.replace(
    /^(\|.+\|)\n(\|[-| :]+\|)\n((?:\|.+\|\n?)+)/gm,
    (_m, headerRow, _sepRow, bodyRows) => {
      const headers = headerRow
        .split('|')
        .filter(Boolean)
        .map((h: string) => `<th>${h.trim()}</th>`)
        .join('');
      const rows = bodyRows
        .trim()
        .split('\n')
        .map((row: string) => {
          const cells = row
            .split('|')
            .filter(Boolean)
            .map((c: string) => `<td>${c.trim()}</td>`)
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');
      return `<table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table>`;
    }
  );

  // Format only prose, leaving code, link targets and other attributes alone.
  if (html.includes('\\') || html.includes('$')) {
    html = html.replace(/<[^>]*>|[^<]+/g, part => part.startsWith('<') ? part : plainAlgebra(part, complexMath));
  }

  // Restore code spans/blocks now (after inline transforms) so <pre> is
  // detected as a block below and inline <code> lands inside its paragraph.
  html = html.replace(/@@(\d+)@@/g, (_m, i) => codeStore[Number(i)] ?? '');

  // Paragraphs — wrap remaining text blocks
  html = html
    .split(/\n\n+/)
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) return '';
      if (/^<[hupbolt]|^<hr|^<table|^<blockquote|^<div/.test(trimmed)) return trimmed;
      return `<p>${trimmed.replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n');

  return html;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escape a string for use inside an HTML attribute value. Input is assumed to
 * have already been through escapeHtml (so &/</> are handled); this closes the
 * remaining quote-breakout vector for double- and single-quoted attributes.
 */
function escapeAttr(text: string): string {
  return text.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export type { Segment } from '@molio/contracts';

/**
 * Split message content into text, fenced-code and interactive-block segments.
 *
 * 实现已下沉到 `@molio/contracts`（daemon 侧统计题卡数要用同一套判定口径，
 * 两处各写一份会漂移）。本文件保留转发层，web 侧 import 路径不变。
 */
export { splitContent } from '@molio/contracts';
