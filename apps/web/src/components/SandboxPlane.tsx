import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { areaFrame, areaSquares } from '../utils/triangleExperiment';
import { AreaSquares, PredictArea, describeRightTriangle, Pythagoras, RightTriangleGuides } from './RightTriangle';
import { useI18n, type I18nContextValue } from '../i18n';
import {
  bounds, circleMetrics, distance, movePoint, triangleMetrics, type PlaneShape, type Point,
} from '../utils/planeGeometry';

const names = { triangle: 'ABC', 'right-triangle': 'ABC', circle: 'OP' };
const fmt = (n: number) => String(Number(n.toFixed(n > 0 && n < 0.1 ? 4 : 2)));
const location = (name: string, [x, y]: Point) => name + '(' + x + ', ' + y + ')';
const directions: Record<string, Point> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1],
};

export function describeFigure(shape: PlaneShape, points: Point[], t: I18nContextValue['t']) {
  const coords = points.map((p, i) => location(names[shape][i], p)).join(' ');
  if (shape === 'right-triangle') return t('sandbox.right-triangle') + ' ' + coords + ' (' + describeRightTriangle(points) + ')';
  const metrics = shape === 'circle' ? circleMetrics(points) : triangleMetrics(points);
  const measure = 'radius' in metrics ? 'r ≈ ' + fmt(metrics.radius) : 'AB ≈ ' + fmt(metrics.base) + ', h ≈ ' + fmt(metrics.height);
  return t('sandbox.' + shape) + ' ' + coords + ' (' + measure + ', S ≈ ' + fmt(metrics.area) + ')';
}

interface Props {
  shape: PlaneShape;
  points: Point[];
  initial: Point[];
  compare: boolean;
  resultFirst?: boolean;
  onMove: (points: Point[]) => void;
}

// One uniform scale for both axes keeps angles and circles true at every card width.
const unit = 30;
const width = (bounds[0] + 1.5) * unit, height = (bounds[1] + 1.5) * unit;
const xy = ([x, y]: Point) => [x * unit, -y * unit].join(',');
function outline(points: Point[]) {
  return points.length === 3
    ? <polygon points={points.map(xy).join(' ')} />
    : <circle cx={points[0][0] * unit} cy={-points[0][1] * unit} r={distance(points[0], points[1]) * unit} />;
}

export function SandboxPlane({ shape, points, initial, compare, resultFirst, onMove }: Props) {
  const { t } = useI18n();
  const grid = useId();
  const hint = useId();
  const board = useRef<SVGSVGElement>(null);
  useEffect(() => {
    // Chromium can start scrolling even with touch-action on an SVG group.
    // React delegates touchstart passively, so cancel only direct handle touches here.
    const svg = board.current!;
    const guard = (event: TouchEvent) => {
      if (event.cancelable && event.target instanceof Element && event.target.closest('.plane-point')) {
        event.preventDefault();
      }
    };
    svg.addEventListener('touchstart', guard, { passive: false });
    return () => svg.removeEventListener('touchstart', guard);
  }, []);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const localPoint = (event: PointerEvent<SVGGElement>) => {
    const matrix = event.currentTarget.ownerSVGElement?.getScreenCTM();
    if (!matrix) return null;
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  };
  const endDrag = (event: PointerEvent<SVGGElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setFrozen(null);
  };
  const right = shape === 'right-triangle';
  const [gridMode, setGridMode] = useState(false);
  const [frozen, setFrozen] = useState<ReturnType<typeof areaFrame> | null>(null);
  const squares = right && !gridMode ? areaSquares(points) : null;
  // Freeze the transform until release. Re-fitting during pointermove would
  // move the board under the pointer and feed that shift into the next move.
  const frame = squares && (frozen ?? areaFrame(squares, initial, compare));
  const view = frame
    ? [(frame.x - frame.size / 2) * unit, (-frame.y - frame.size / 2) * unit, frame.size * unit, frame.size * unit]
    : [-width, -height, 2 * width, 2 * height];
  const scale = frame ? frame.size * unit / 390 : 1;
  const handleScale = frame ? Math.min(scale, distance(points[0], points[2]) * unit / 22,
    distance(points[1], points[2]) * unit / 22) : 1;
  const measure = shape === 'circle' ? circleMetrics : triangleMetrics;
  const current = measure(points);
  const original = compare ? measure(initial) : null;
  const triangle = 'base' in current ? current : null;
  const rows = 'base' in current ? [
    [t('sandbox.base'), fmt(current.base)],
    ['BC · CA', fmt(distance(points[1], points[2])) + ' · ' + fmt(distance(points[2], points[0]))],
    [t('sandbox.height'), fmt(current.height)],
    ['∠A · ∠B · ∠C', current.angles ? current.angles.map(a => a + '°').join(' + ') + ' = 180°' : '—'],
  ] : [
    [t('sandbox.radius'), fmt(current.radius)],
    [t('sandbox.diameter'), fmt(current.diameter)],
    [t('sandbox.circumference'), fmt(current.circumference)],
  ];
  const mean = (axis: number) => points.reduce((sum, p) => sum + p[axis], 0) / points.length;

  const plot = (
      <div className="sandbox-graph">
        <svg ref={board} className={frame ? 'pyth-areas' : undefined} viewBox={view.join(' ')} width="100%" role="group"
          aria-label={t('sandbox.' + shape)} aria-describedby={hint} data-testid="sandbox-board">
          <defs>
            <pattern id={grid} width={unit} height={unit} patternUnits="userSpaceOnUse">
              <path className="grid" d={'M0 ' + unit + 'V0H' + unit} fill="none" strokeWidth="2" />
            </pattern>
          </defs>
          {squares ? <AreaSquares squares={squares} unit={unit} scale={scale} /> :
            <rect x={-width} y={-height} width={2 * width} height={2 * height} fill={'url(#' + grid + ')'} />}
          {compare && <g className="plane-original" data-testid="sandbox-baseline">{outline(initial)}</g>}
          <g className="plane-outline">{outline(points)}</g>
          {right ? <RightTriangleGuides points={points} unit={unit} areaScale={frame ? scale : undefined} /> : triangle ? (
            <g className="plane-guide" data-testid="sandbox-altitude">
              <path d={'M' + xy(points[2]) + 'L' + xy(triangle.foot) + (triangle.extension ? 'L' + xy(triangle.extension) : '')} />
              {triangle.marker && <polyline className="plane-right-angle" points={triangle.marker.map(xy).join(' ')} />}
            </g>
          ) : <path className="plane-guide" d={'M' + xy(points[0]) + 'L' + xy(points[1])} />}
          {points.map(([x, y], i) => {
            const name = names[shape][i];
            const angle = Math.atan2(y - mean(1), x - mean(0));
            return (
              <g key={name} className={right ? 'plane-point pyth-point-' + name : 'plane-point'} transform={'translate(' + xy([x, y]) + ')'}
                role="button" tabIndex={0} aria-label={location(name, points[i])} aria-describedby={hint}
                data-testid={'sandbox-point-' + name}
                onPointerDown={e => {
                  if (e.button !== 0 || drag.current) return;
                  const p = localPoint(e);
                  if (!p) return;
                  e.preventDefault();
                  e.currentTarget.focus({ preventScroll: true });
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setFrozen(frame);
                  drag.current = { id: e.pointerId, dx: p.x / unit - x, dy: -p.y / unit - y };
                }}
                onPointerMove={e => {
                  const active = drag.current;
                  if (!active || active.id !== e.pointerId) return;
                  const p = localPoint(e);
                  if (p) onMove(movePoint(shape, points, i, [p.x / unit - active.dx, -p.y / unit - active.dy]));
                }}
                onLostPointerCapture={endDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
                onKeyDown={e => {
                  const d = directions[e.key];
                  if (!d) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const step = e.shiftKey ? 1 : .1;
                  onMove(movePoint(shape, points, i, [x + d[0] * step, y + d[1] * step]));
                }}>
                <g transform={'scale(' + handleScale + ')'}>
                  <circle r="20" fill="transparent" />
                  <circle className="plane-halo" r="14" />
                  <circle className="plane-handle" r="8" />
                  <text x={24 * Math.cos(angle)} y={-24 * Math.sin(angle)} textAnchor="middle" dominantBaseline="central">{name}</text>
                </g>
              </g>
            );
          })}
        </svg>
      </div>
  );
  const result = (
      <div className="plane-readings" data-testid="sandbox-readings" aria-live="polite">
        {right ? (
          <>
            <div className="pyth-mode">
              <button type="button" data-testid="sandbox-areas" aria-pressed={!gridMode}
                onClick={() => setGridMode(false)}>{t('sandbox.areas')}</button>
              <button type="button" data-testid="sandbox-grid" aria-pressed={gridMode}
                onClick={() => setGridMode(true)}>{t('sandbox.grid')}</button>
            </div>
            <Pythagoras points={points} original={compare ? initial : undefined} onMove={onMove} />
            <PredictArea points={points} onMove={onMove} />
          </>
        ) : <>
          <div className="plane-result">
            <span>{t('sandbox.area')} · {triangle ? '½ × AB × h' : 'πr²'}</span>
            <strong data-testid="sandbox-area">{fmt(current.area)}</strong>
          </div>
          <dl>{rows.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
          {triangle && !triangle.angles && <strong data-testid="sandbox-collinear">{t('sandbox.collinear')}</strong>}
          {original && <span className="plane-legend">
            {t('sandbox.initial')} · {'radius' in original ? 'r ≈ ' + fmt(original.radius) : 'h ≈ ' + fmt(original.height)}
            {' · S ≈ ' + fmt(original.area)}
          </span>}
        </>}
        <p id={hint}>{t(right ? 'sandbox.dragRight' : triangle ? 'sandbox.dragTriangle' : 'sandbox.dragCircle')} {t('sandbox.moveKeys')}</p>
      </div>
  );
  return (
    <div className="sandbox-explorer sandbox-plane" data-testid="sandbox-plane" data-result-first={resultFirst || undefined}>
      {resultFirst ? <>{result}{plot}</> : <>{plot}{result}</>}
    </div>
  );
}
