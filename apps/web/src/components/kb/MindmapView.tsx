/**
 * Read-only mind map view (phase 3 output): renders a Markdown outline as an
 * interactive markmap — zoom, click-to-collapse, fit — with NO editing
 * (anti-goal: Molio never becomes a mind map editor).
 *
 * Lazily loaded (lazy(() => import('./MindmapView'))): markmap-view pulls the
 * full d3 package, which must stay out of the main bundle.
 *
 * Same feed for both file kinds: `.md` documents and `.xmind` files (whose
 * markdown comes from the phase-1 parser via readFile) — zero divergence.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Transformer } from 'markmap-lib';
import { Markmap } from 'markmap-view';
import { sanitizeMindmapTree } from './mindmapSanitize';

export interface MindmapViewProps {
  content: string;
  testId?: string;
}

export default function MindmapView({ content, testId = 'kb-mindmap-canvas' }: MindmapViewProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const mmRef = useRef<Markmap | null>(null);
  // One transformer for the component's lifetime (stateless; hoisted per M3).
  const transformer = useMemo(() => new Transformer(), []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    // Sanitize BEFORE anything reaches markmap: markmap-lib runs markdown-it
    // with html:true and markmap-view injects node content as raw HTML —
    // hostile documents must not run script in the renderer (review C2).
    const { root } = transformer.transform(content);
    sanitizeMindmapTree(root);
    if (!mmRef.current) {
      mmRef.current = Markmap.create(svg, { autoFit: true }, root);
    } else {
      mmRef.current.setData(root);
    }
  }, [content, transformer]);

  useEffect(() => {
    return () => {
      mmRef.current?.destroy();
      mmRef.current = null;
    };
  }, []);

  return (
    <div className="kb-mindmap-canvas" data-testid={testId}>
      <svg ref={svgRef} width="100%" height="100%" />
    </div>
  );
}
