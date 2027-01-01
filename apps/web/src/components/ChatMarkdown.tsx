import { memo, useEffect, useMemo, useRef } from 'react';
import { renderMarkdown } from '../utils/markdown';
import { ensureMathJax } from '../utils/mathjaxLoader';

// Only bounded math from prose reaches this hook, after HTML escaping and
// code protection. Do not pass arbitrary TeX commands to the full KB loader.
const mathCommands = /\\(?:(?:[dt]?frac|sqrt|boxed|underbrace|overbrace|left|right|text|mathrm|Delta|pm|times|cdot|approx|[lg]eq?|neq?)(?![a-zA-Z])|[,;! ])/g;

export const ChatMarkdown = memo(function ChatMarkdown({ text }: { text: string }) {
  const root = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    let count = 0;
    return renderMarkdown(text, (raw, expr, display) => {
      const rest = expr.replace(mathCommands, '');
      if (count >= 12 || rest === expr || !/^[\w\s\u3400-\u9fff²Δ±≈≤≥×≠+−=|(),、，.{}^/-]+$/.test(rest)) return raw;
      count++;
      return '<span data-testid="chat-math" class="chat-math' + (display ? ' display' : '') + '">'
        + raw.replace(/\n/g, ' ') + '</span>';
    });
  }, [text]);

  useEffect(() => {
    const slots = root.current?.querySelectorAll<HTMLElement>('.chat-math');
    if (!slots?.length) return;
    let active = true;
    void ensureMathJax().then(() => {
      if (!active) return;
      const math = (window as unknown as { MathJax: {
        texReset(): void;
        tex2svg(input: string, options: { display: boolean }): HTMLElement;
      } }).MathJax;
      for (const slot of slots) {
        const source = slot.textContent?.slice(2, -2).trim();
        if (!source || slot.children.length) continue;
        try {
          math.texReset();
          const result = math.tex2svg(source, { display: slot.classList.contains('display') });
          // Match the KB reader: attach only the drawing. The container also
          // includes an assistive MathML copy which Chromium can paint twice.
          const svg = result.querySelector(':scope > svg');
          if (!svg?.querySelector('use') || svg.querySelector('[data-mjx-error], a, image, foreignObject, script')) continue;
          svg.setAttribute('aria-label', source);
          slot.replaceChildren(svg);
        } catch { /* Leave the original formula readable. */ }
      }
    }).catch(() => { /* The local renderer is optional. */ });
    return () => { active = false; };
  }, [html]);

  return <div ref={root} dangerouslySetInnerHTML={{ __html: html }} />;
});
