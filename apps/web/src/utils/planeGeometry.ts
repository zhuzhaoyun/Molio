// Cartesian coordinates in grid units. One tenth of a unit is the smallest move.
export type Point = [number, number];
export type PlaneShape = 'triangle' | 'right-triangle' | 'circle';
export const bounds: Point = [8, 5];

export function distance(a: Point, b: Point) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function room([x, y]: Point) {
  return Math.min(bounds[0] - Math.abs(x), bounds[1] - Math.abs(y));
}

export function validPoints(shape: PlaneShape, points: unknown): points is Point[] {
  if (!Array.isArray(points) || points.length !== (shape === 'circle' ? 2 : 3)) return false;
  if (!points.every(p => Array.isArray(p) && p.length === 2 &&
    p.every((v, i) => typeof v === 'number' && Math.abs(v) <= bounds[i] && Number.isInteger(v * 10)))) return false;
  if (points.some((p, i) => points.slice(0, i).some(q => distance(p, q) < 1 - 1e-9))) return false;
  if (shape === 'circle') return distance(points[0], points[1]) <= room(points[0]) + 1e-9;
  // C is the right vertex. Minimum separation above also excludes zero-length legs.
  if (shape === 'right-triangle') return points[0][1] === points[2][1] && points[1][0] === points[2][0];
  return triangleMetrics(points).area > 0;
}

const snap = (v: number) => Math.round(v * 10) / 10;
const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(limit, snap(v)));

// CA is horizontal, CB vertical. Preserve the starting quadrant even when
// the pointer crosses C or leaves the board, and keep at least one grid unit.
export function legRange(points: Point[], axis: 0 | 1) {
  const anchor = points[2][axis];
  const sign = Math.sign(points[axis][axis] - anchor);
  return { anchor, sign, max: snap(bounds[axis] - sign * anchor) };
}

export function resizeLeg(points: Point[], axis: 0 | 1, length: number): Point[] {
  const { anchor, sign, max } = legRange(points, axis);
  const next: Point = [...points[axis]];
  next[axis] = snap(anchor + sign * Math.min(max, Math.max(1, length)));
  return points.map((p, i) => i === axis ? next : p);
}

function moveRightTriangle(points: Point[], index: number, target: Point): Point[] {
  if (index === 0 || index === 1) {
    const { anchor, sign } = legRange(points, index);
    return resizeLeg(points, index, (target[index] - anchor) * sign);
  }
  const delta = (axis: 0 | 1) => {
    const anchor = points[2][axis], end = points[axis][axis];
    const min = -bounds[axis] - Math.min(anchor, end);
    const max = bounds[axis] - Math.max(anchor, end);
    // Snap the shared displacement first. Rounding half steps separately
    // for A, B and C can otherwise change a leg while the figure translates.
    return snap(Math.max(min, Math.min(max, target[axis] - anchor)));
  };
  const dx = delta(0), dy = delta(1);
  return points.map(([x, y]) => [snap(x + dx), snap(y + dy)]);
}

// Compute each square directly from its endpoints in integer tenths.
// In particular, never square a rounded display value of the hypotenuse.
export function rightMetrics([A, B, C]: Point[]) {
  const square = (p: Point, q: Point) =>
    Math.round(10 * (p[0] - q[0])) ** 2 + Math.round(10 * (p[1] - q[1])) ** 2;
  const aa = square(B, C), bb = square(A, C), cc = square(A, B);
  return {
    a: Math.sqrt(aa) / 10, b: Math.sqrt(bb) / 10, c: Math.sqrt(cc) / 10,
    a2: aa / 100, b2: bb / 100, c2: cc / 100, equal: aa + bb === cc,
  };
}

export function movePoint(shape: PlaneShape, points: Point[], index: number, [x, y]: Point): Point[] {
  if (shape === 'right-triangle') return moveRightTriangle(points, index, [x, y]);
  const [a, b] = points;
  if (shape === 'circle' && index === 0) {
    // Keep the radius vector intact. Round the margin outward to stay inside the grid.
    const margin = Math.ceil(distance(a, b) * 10 - 1e-9) / 10;
    const cx = clamp(x, snap(bounds[0] - margin)), cy = clamp(y, snap(bounds[1] - margin));
    return [[cx, cy], [snap(b[0] + cx - a[0]), snap(b[1] + cy - a[1])]];
  }
  let next: Point = [clamp(x, bounds[0]), clamp(y, bounds[1])];
  if (shape === 'circle' && distance(a, next) > room(a) + 1e-9) {
    const scale = room(a) / distance(a, next);
    // Snap towards O so the projected edge never crosses the frame.
    next = next.map((v, i) => snap(a[i] + Math.trunc((v - a[i]) * scale * 10) / 10)) as Point;
  }
  if (points.some((p, i) => i !== index && distance(p, next) < 1 - 1e-9)) return points;
  return points.map((p, i) => i === index ? next : p);
}

// Allocate leftover hundredths to the largest fractions, so the displayed sum stays 180°.
function roundedAngles(angles: number[]) {
  const values = angles.map(a => Math.floor(a * 100));
  const remaining = 18000 - values.reduce((sum, a) => sum + a, 0);
  const remainder = (i: number) => angles[i] * 100 - values[i];
  const order = [0, 1, 2].sort((i, j) => remainder(j) - remainder(i));
  for (const i of order.slice(0, remaining)) values[i]++;
  return values.map(a => a / 100);
}

export function triangleMetrics([a, b, c]: Point[]) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const base = distance(a, b);
  const projection = ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / (base * base);
  const foot: Point = [a[0] + projection * dx, a[1] + projection * dy];
  // The determinant is a multiple of 0.01 on our grid, including exact collinearity.
  const twiceArea = Math.abs(Math.round(100 * (dx * (c[1] - a[1]) - dy * (c[0] - a[0])))) / 100;
  const angle = (p: Point, q: Point, r: Point) =>
    Math.atan2(twiceArea, (q[0] - p[0]) * (r[0] - p[0]) + (q[1] - p[1]) * (r[1] - p[1])) * 180 / Math.PI;
  const height = twiceArea / base;
  // Draw the square from the foot towards C and towards the farther base endpoint.
  const along = (projection > .5 ? -1 : 1) / (3 * base);
  const corner = (s: number, t: number): Point => [
    foot[0] + s * dx * along + t * (c[0] - foot[0]) / (3 * height),
    foot[1] + s * dy * along + t * (c[1] - foot[1]) / (3 * height),
  ];
  return {
    base, height, area: twiceArea / 2, foot,
    marker: height > .5 ? [corner(1, 0), corner(1, 1), corner(0, 1)] : null,
    extension: projection < 0 ? a : projection > 1 ? b : null,
    angles: twiceArea ? roundedAngles([angle(a, b, c), angle(b, c, a), angle(c, a, b)]) : null,
  };
}

export function circleMetrics([o, p]: Point[]) {
  const radius = distance(o, p);
  return { radius, diameter: 2 * radius, circumference: 2 * Math.PI * radius, area: Math.PI * radius ** 2 };
}
