import { useState } from 'react';
import { nextTrial, type areaSquares } from '../utils/triangleExperiment';
import { useI18n } from '../i18n';
import { legRange, resizeLeg, rightMetrics, type Point } from '../utils/planeGeometry';

type Measurements = ReturnType<typeof rightMetrics>;

function hypotenuse({ c }: Measurements) {
  return Number.isInteger(c * 10) ? '= ' + c : '≈ ' + c.toFixed(2);
}

function squareEquation(m: Measurements) {
  return m.a2 + ' + ' + m.b2 + (m.equal ? ' = ' : ' ≠ ') + m.c2;
}

export function describeRightTriangle(points: Point[]) {
  const m = rightMetrics(points);
  return '∠C = 90°, BC = ' + m.a + ', AC = ' + m.b + ', AB ' + hypotenuse(m) +
    ', BC² + AC² ' + (m.equal ? '=' : '≠') + ' AB² (' + squareEquation(m) + ')';
}

export function AreaSquares({ squares, unit, scale }: {
  squares: ReturnType<typeof areaSquares>; unit: number; scale: number;
}) {
  return squares.map(({ name, vertices: [origin, end, far, outer], area }) => {
    const side = Math.sqrt(area);
    const at = (i: number, j: number) => {
      const lerp = (axis: 0 | 1) => origin[axis] + (end[axis] - origin[axis]) * i + (outer[axis] - origin[axis]) * j;
      return lerp(0) * unit + ',' + -lerp(1) * unit;
    };
    const lines = [];
    for (let i = 1; i < side; i++) {
      const t = i / side;
      lines.push('M' + at(t, 0) + 'L' + at(t, 1) + 'M' + at(0, t) + 'L' + at(1, t));
    }
    const size = Math.min(21 * scale, side * unit / (String(area).length * .65 + 1));
    return (
      <g className={'pyth-face pyth-' + name} key={name} data-testid={'sandbox-square-' + name}>
        <polygon points={[at(0, 0), at(1, 0), at(1, 1), at(0, 1)].join(' ')} />
        <path d={lines.join(' ')} />
        {size >= 13 * scale && <text x={(origin[0] + far[0]) * unit / 2} y={-(origin[1] + far[1]) * unit / 2}
          style={{ fontSize: size, strokeWidth: size * .45 }} textAnchor="middle" dominantBaseline="central">{area}</text>}
      </g>
    );
  });
}

// The board maps positive y upwards. Label each side on the outside of the triangle.
export function RightTriangleGuides({ points, unit, areaScale }: { points: Point[]; unit: number; areaScale?: number }) {
  const [A, B, C] = points;
  const m = rightMetrics(points);
  const x = (A[0] - C[0]) * unit, y = (C[1] - B[1]) * unit;
  const sx = Math.sign(x), sy = Math.sign(y);
  const mark = Math.min(17 * (areaScale ?? 1), Math.min(m.a, m.b) * unit / 2);
  return (
    <g transform={'translate(' + C[0] * unit + ',' + -C[1] * unit + ')'} className="pyth-guides">
      <path className="pyth-a" d={'M0 0V' + y} />
      <path className="pyth-b" d={'M0 0H' + x} />
      <path className="pyth-c" d={'M0 ' + y + 'L' + x + ' 0'} />
      <path data-testid="sandbox-right-angle" className="pyth-corner"
        d={'M0 ' + sy * mark + 'h' + sx * mark + 'V0'} />
      {!areaScale && <>
        <text className="pyth-a" transform={'translate(' + -sx * 24 + ',' + y / 2 + ') rotate(-90)'} textAnchor="middle">
          {m.a < 2 ? 'a' : 'a = ' + m.a}
        </text>
        <text className="pyth-b" x={x / 2} y={-sy * 24} textAnchor="middle">
          {m.b < 2 ? 'b' : 'b = ' + m.b}
        </text>
        <text className="pyth-c" x={x / 2 + sx * 18} y={y / 2 + sy * 22} textAnchor="middle">
          {m.c < 3 || m.b < 2.5 ? 'c' : 'c ' + hypotenuse(m)}
        </text>
      </>}
    </g>
  );
}

interface Props {
  points: Point[];
  original?: Point[];
  onMove: (points: Point[]) => void;
}

export function Pythagoras({ points, original, onMove }: Props) {
  const { t } = useI18n();
  const m = rightMetrics(points);
  const leg = (axis: 0 | 1, value: number, label: string) => {
    const { max } = legRange(points, axis);
    return (
      <label className={'pyth-leg ' + (axis === 0 ? 'pyth-b' : 'pyth-a')}>
        <span>{label}</span>
        <input type="range" min={1} max={max} step={0.1} value={value} disabled={max <= 1}
          aria-label={label} data-testid={axis === 0 ? 'sandbox-leg-b' : 'sandbox-leg-a'}
          onChange={event => onMove(resizeLeg(points, axis, event.currentTarget.valueAsNumber))} />
        <strong>{value}</strong>
      </label>
    );
  };
  return (
    <div className="pyth-check" data-testid="sandbox-pythagoras">
      <div className="pyth-title">
        <strong>{t('sandbox.pythagoras')}</strong>
        <span>∠C = 90°</span>
      </div>
      <div className="pyth-equation">
        <span className="pyth-a">{m.a}²</span> + <span className="pyth-b">{m.b}²</span>
        {m.equal ? ' = ' : ' ≠ '}<span className="pyth-c">c²</span>
        <strong data-testid="sandbox-square-sum">
          <span className="pyth-a">{m.a2}</span> + <span className="pyth-b">{m.b2}</span>
          {m.equal ? ' = ' : ' ≠ '}<span className="pyth-c">{m.c2}</span>
        </strong>
      </div>
      {leg(1, m.a, 'a · BC')}
      {leg(0, m.b, 'b · AC')}
      <div className="pyth-hypotenuse pyth-c">
        <span>{t('sandbox.hypotenuse')} c · AB</span>
        <strong data-testid="sandbox-hypotenuse">√{m.c2} {hypotenuse(m)}</strong>
      </div>
      {original && <span className="plane-legend">{t('sandbox.initial')} · {squareEquation(rightMetrics(original))}</span>}
    </div>
  );
}

export function PredictArea({ points, onMove }: Pick<Props, 'points' | 'onMove'>) {
  const { t } = useI18n();
  const trial = nextTrial(points);
  const [answer, setAnswer] = useState<{ target: Point[]; correct: boolean; explanation: string }>();
  if (answer && points === answer.target) {
    return (
      <div className="pyth-predict" data-testid="sandbox-feedback" role="status">
        <strong>{t(answer.correct ? 'sandbox.correct' : 'sandbox.review')}</strong> {answer.explanation}
        <button type="button" onClick={() => setAnswer(undefined)}>{t('sandbox.again')}</button>
      </div>
    );
  }
  if (!trial) return null;
  const { leg, from, to, before, after, delta, next } = trial;
  const choose = (sign: number) => {
    setAnswer({ target: next, correct: sign === Math.sign(delta),
      explanation: t('sandbox.explainArea', {
        leg, from, to, before, after, change: (delta > 0 ? '+' : '−') + Math.abs(delta),
      }),
    });
    onMove(next);
  };
  return (
    <div className="pyth-predict" data-testid="sandbox-predict">
      <div>{t('sandbox.predict', { leg, from, to })}</div>
      {['smaller', 'same', 'larger'].map((key, i) => (
        <button key={key} type="button" data-testid={'sandbox-predict-' + key}
          onClick={() => choose(i - 1)}>{t('sandbox.' + key)}</button>
      ))}
    </div>
  );
}
