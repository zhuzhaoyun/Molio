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

// The board maps positive y upwards. Label each side on the outside of the triangle.
export function RightTriangleGuides({ points, unit }: { points: Point[]; unit: number }) {
  const [A, B, C] = points;
  const m = rightMetrics(points);
  const x = (A[0] - C[0]) * unit, y = (C[1] - B[1]) * unit;
  const sx = Math.sign(x), sy = Math.sign(y);
  const mark = Math.min(17, Math.min(m.a, m.b) * unit / 2);
  return (
    <g transform={'translate(' + C[0] * unit + ',' + -C[1] * unit + ')'} className="pyth-guides">
      <path className="pyth-a" d={'M0 0V' + y} />
      <path className="pyth-b" d={'M0 0H' + x} />
      <path className="pyth-c" d={'M0 ' + y + 'L' + x + ' 0'} />
      <path data-testid="sandbox-right-angle" className="pyth-corner"
        d={'M0 ' + sy * mark + 'h' + sx * mark + 'V0'} />
      <text className="pyth-a" transform={'translate(' + -sx * 24 + ',' + y / 2 + ') rotate(-90)'} textAnchor="middle">
        {m.a < 2 ? 'a' : 'a = ' + m.a}
      </text>
      <text className="pyth-b" x={x / 2} y={-sy * 24} textAnchor="middle">
        {m.b < 2 ? 'b' : 'b = ' + m.b}
      </text>
      <text className="pyth-c" x={x / 2 + sx * 18} y={y / 2 + sy * 22} textAnchor="middle">
        {m.c < 3 || m.b < 2.5 ? 'c' : 'c ' + hypotenuse(m)}
      </text>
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
  const square = (name: string, length: number) => (
    <div className={'pyth-square pyth-' + name}>
      <span style={{ width: (length / m.c) * 100 + '%', backgroundSize: (100 / length) + '% ' + (100 / length) + '%' }} />
      <b>{name}²</b>
    </div>
  );
  return (
    <div className="pyth-check" data-testid="sandbox-pythagoras">
      <div className="pyth-title">
        <strong>{t('sandbox.pythagoras')}</strong>
        <span>∠C = 90°</span>
      </div>
      <div className="pyth-squares" aria-hidden="true">
        {square('a', m.a)}<span>+</span>{square('b', m.b)}<span>=</span>{square('c', m.c)}
      </div>
      <div className="pyth-equation">
        <span className="pyth-a">{m.a}²</span> + <span className="pyth-b">{m.b}²</span>
        {m.equal ? ' = ' : ' ≠ '}<span className="pyth-c">c²</span>
        <strong data-testid="sandbox-square-sum">{squareEquation(m)}</strong>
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
