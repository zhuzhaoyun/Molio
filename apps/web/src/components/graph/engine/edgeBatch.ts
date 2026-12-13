import { Color, Mesh, MeshGeometry, Texture } from 'pixi.js';

interface Point { id: string; x?: number; y?: number }
interface Segment { source: Point; target: Point }

/** Each edge is two indexed triangles in world coordinates. Pixi owns the
 * transform, so pan, zoom and image export all use the same GPU buffer. */
export class EdgeBatch {
  private readonly links: Segment[];
  readonly mesh: Mesh;
  private readonly geometry: MeshGeometry;
  private readonly incident = new Map<string, number[]>();
  private width = -1;

  constructor(links: Segment[]) {
    this.links = links;
    const positions = new Float32Array(links.length * 8);
    const indices = new Uint32Array(links.length * 6);
    links.forEach(({ source, target }, i) => {
      const v = i * 4;
      indices.set([v, v + 1, v + 2, v, v + 2, v + 3], i * 6);
      for (const node of [source, target]) {
        let rows = this.incident.get(node.id);
        if (!rows) this.incident.set(node.id, rows = []);
        rows.push(i);
      }
    });
    this.geometry = new MeshGeometry({ positions, indices });
    this.mesh = new Mesh({ geometry: this.geometry, texture: Texture.WHITE, eventMode: 'none' });
  }

  update(cx: number, cy: number, width: number, color: string, dimmed: boolean, moved?: Iterable<string>): void {
    this.mesh.position.set(cx, cy);
    const tint = Color.shared.setValue(color);
    this.mesh.alpha = tint.alpha * (dimmed ? 0.2 : 1);
    this.mesh.tint = tint.toNumber(); // Pixi 的 tint setter 也会复用 Color.shared
    const out = this.geometry.positions;
    const write = (i: number) => {
      const { source, target } = this.links[i];
      const x = source.x!, y = source.y!, u = target.x!, v = target.y!;
      const dx = u - x, dy = v - y;
      const half = width * 0.5 / (Math.sqrt(dx * dx + dy * dy) || 1);
      const a = dy * half, b = dx * half;
      const p = i * 8;
      out[p] = x + a; out[p + 1] = y - b;
      out[p + 2] = x - a; out[p + 3] = y + b;
      out[p + 4] = u - a; out[p + 5] = v + b;
      out[p + 6] = u + a; out[p + 7] = v - b;
    };
    let dirty = false;
    if (moved && width === this.width) {
      for (const key of moved) {
        for (const i of this.incident.get(key) ?? []) {
          write(i);
          dirty = true;
        }
      }
    } else {
      for (let i = 0; i < this.links.length; i++) write(i);
      this.width = width;
      dirty = true;
    }
    if (dirty) this.geometry.getBuffer('aPosition').update();
  }

  focused(key: string): readonly number[] {
    return this.incident.get(key) ?? [];
  }

  destroy(): void {
    this.mesh.destroy();
    this.geometry.destroy(true);
  }
}
