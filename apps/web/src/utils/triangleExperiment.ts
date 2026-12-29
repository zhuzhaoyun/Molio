import { legRange, resizeLeg, rightMetrics, validPoints, type Point } from './planeGeometry.ts';

// Walk the three edges in the same order. Rotate each edge away from
// the triangle, including when one or both axes have been reflected.
export function areaSquares(points: Point[]) {
  const [A, B, C] = points;
  const direction = Math.sign((A[0] - C[0]) * (B[1] - C[1]));
  const m = rightMetrics(points);
  function square(name: string, start: Point, end: Point, area: number) {
    const dx = end[0] - start[0], dy = end[1] - start[1];
    const offset = ([x, y]: Point): Point => [x + direction * dy, y - direction * dx];
    return { name, vertices: [start, end, offset(end), offset(start)], area };
  }
  return [square('a', B, C, m.a2), square('b', C, A, m.b2), square('c', A, B, m.c2)];
}

// Fit the three squares, leaving room for handles. During translation keep
// the previous anchor in the frame so C can actually move across the board.
export function areaFrame(squares: ReturnType<typeof areaSquares>, initial: Point[], compare: boolean) {
  const corners = squares.flatMap(s => s.vertices);
  const C = squares[1].vertices[0];
  const range = (axis: 0 | 1) => {
    const coords = corners.map(p => p[axis]);
    const shift = initial[2][axis] - C[axis];
    const extra = compare ? initial.map(p => p[axis]) : [];
    const min = Math.min(Math.min(...coords) + Math.min(0, shift), ...extra);
    const max = Math.max(Math.max(...coords) + Math.max(0, shift), ...extra);
    return { center: (min + max) / 2, span: max - min };
  };
  const x = range(0), y = range(1);
  const size = Math.max(x.span, y.span) * 1.13;
  return { x: x.center, y: y.center, size };
}

// Shorten the longer leg, or grow one of two equal legs if the board permits.
export function nextTrial(points: Point[]) {
  const { a, b, c2 } = rightMetrics(points);
  const axis = b > a || (a === b && legRange(points, 0).max > b) ? 0 : 1;
  const from = Math.max(a, b);
  const max = legRange(points, axis).max;
  const to = a === b && max > from ? Math.min(max, Math.round((from + 1) * 10) / 10)
    : Math.max(1, Math.round((from - 1) * 10) / 10);
  if (from === to) return null;
  const next = resizeLeg(points, axis, to);
  const result = rightMetrics(next);
  return {
    leg: axis === 0 ? 'b' : 'a', from, to, next, before: c2, after: result.c2,
    delta: Math.round((result.c2 - c2) * 100) / 100,
  };
}

const prefix = '<!-- molio-right-triangle-v1 ';
export function trialMarker(initial: Point[], points: Point[]) {
  return prefix + JSON.stringify([initial, points]) + ' -->';
}

// Notes are editable. Only accept a small, versioned pair of valid figures.
// No code, UI labels or results are taken from the document.
export function readTrial(content: string) {
  if (!content.startsWith(prefix)) return null;
  const line = content.slice(0, 256).split(/\r?\n/, 1)[0];
  if (!line.endsWith(' -->')) return null;
  try {
    const data: unknown = JSON.parse(line.slice(prefix.length, -4));
    if (!Array.isArray(data) || data.length !== 2) return null;
    const [initial, points] = data;
    if (!validPoints('right-triangle', initial) || !validPoints('right-triangle', points)) return null;
    return { initial, points, key: line };
  } catch {
    return null;
  }
}
