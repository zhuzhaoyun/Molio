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
import { useEffect, useRef } from 'react';
import { Transformer } from 'markmap-lib';
import { Markmap } from 'markmap-view';

export interface MindmapViewProps {
  content: string;
  testId?: string;
}

export default function MindmapView({ content, testId = 'kb-mindmap-canvas' }: MindmapViewProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const mmRef = useRef<Markmap | null>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const transformer = new Transformer();
    const { root } = transformer.transform(content);
    if (!mmRef.current) {
      mmRef.current = Markmap.create(svg, { autoFit: true }, root);
    } else {
      mmRef.current.setData(root);
      mmRef.current.fit();
    }
  }, [content]);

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
