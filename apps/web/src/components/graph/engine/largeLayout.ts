import type { ForceParams } from '../types.ts';

interface Point {
  id: string;
  x?: number;
  y?: number;
  radius: number;
}

type Neighbours = ReadonlyMap<string, ReadonlySet<string>>;

/** Pack graph communities in size order. A breadth-first walk keeps linked notes
 * together even when the server has no communities (filtered or directory graphs).
 * Coordinates stay in simulation space so resize, zoom and export share the layout. */
export function placeLargeGraph(
  nodes: Point[], adjacency: Neighbours, groups: readonly string[][], forces: ForceParams, scale: number,
): void {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const assigned = new Set<string>();
  const blocks: Point[][] = [];
  for (const members of groups) {
    const block: Point[] = [];
    for (const id of members) {
      const n = byId.get(id);
      if (n && !assigned.has(id)) {
        block.push(n);
        assigned.add(id);
      }
    }
    if (block.length) blocks.push(block);
  }
  // Include hubs, dead links, small components and isolated nodes exactly once.
  const rest = nodes.filter(n => !assigned.has(n.id));
  if (rest.length) blocks.push(rest);
  blocks.sort((a, b) => b.length - a.length);
  const spacing = scale * Math.max(15, Math.min(50,
    (Math.sqrt(Math.abs(forces.repelStrength)) + forces.linkDistance / 22) /
    (1 + forces.linkStrength * 0.25)));
  let ring = 0, outer = 0, angle = 0;
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (const block of blocks) {
    const members = new Set(block.map(n => n.id));
    const degree = (n: Point) => adjacency.get(n.id)?.size ?? 0;
    block.sort((a, b) => degree(b) - degree(a));
    const order: Point[] = [];
    for (const first of block) {
      if (!members.delete(first.id)) continue;
      const start = order.length;
      order.push(first);
      for (let i = start; i < order.length; i++) {
        for (const id of adjacency.get(order[i].id) ?? []) {
          if (members.delete(id)) order.push(byId.get(id)!);
        }
      }
    }
    const core = Math.max(0, order[0].radius - spacing);
    const radius = spacing * (Math.sqrt(order.length) + 1) + core;
    let x = 0, y = 0;
    if (outer > 0) {
      if (!ring || angle + 2 * Math.asin(radius / ring) > 2 * Math.PI) {
        ring = outer + radius + spacing / (0.5 + forces.centerStrength);
        angle = 0;
      }
      const half = Math.asin(radius / ring);
      angle += half;
      x = ring * Math.cos(angle);
      y = ring * Math.sin(angle);
      angle += half;
    }
    outer = Math.max(outer, ring + radius);
    order.forEach((n, i) => {
      const dist = i === 0 ? 0 : spacing * Math.sqrt(i) + core;
      n.x = x + Math.cos(i * golden) * dist;
      n.y = y + Math.sin(i * golden) * dist;
    });
  }
}

/** A spring to the dragged node and a second one to each neighbour's rest
 * position. No integration of unrelated nodes, including on pointer release. */
export class LocalSprings {
  private readonly anchor: Point;
  private readonly neighbours: { node: Point; x: number; y: number; vx: number; vy: number; weight: number }[] = [];
  private readonly x: number;
  private readonly y: number;

  constructor(anchor: Point, adjacency: Neighbours, nodes: ReadonlyMap<string, Point>) {
    this.anchor = anchor;
    this.x = anchor.x!;
    this.y = anchor.y!;
    const seen = new Set([anchor.id]);
    const visit = (id: string, weight: number) => {
      for (const key of adjacency.get(id) ?? []) {
        if (this.neighbours.length >= 96) break;
        if (seen.has(key)) continue;
        const node = nodes.get(key);
        if (!node) continue;
        seen.add(key);
        this.neighbours.push({ node, weight, x: node.x!, y: node.y!, vx: 0, vy: 0 });
      }
    };
    visit(anchor.id, 0.28);
    for (const { node } of this.neighbours.slice()) {
      if (this.neighbours.length >= 96) break;
      visit(node.id, 0.085);
    }
  }

  step(): void {
    const dx = this.anchor.x! - this.x, dy = this.anchor.y! - this.y;
    const limit = Math.min(1, 450 / (Math.hypot(dx, dy) || 1));
    for (const n of this.neighbours) {
      const p = n.node;
      n.vx = n.vx * 0.54 + (n.x + dx * limit * n.weight - p.x!) * 0.24;
      n.vy = n.vy * 0.54 + (n.y + dy * limit * n.weight - p.y!) * 0.24;
      p.x! += n.vx;
      p.y! += n.vy;
    }
  }
}
