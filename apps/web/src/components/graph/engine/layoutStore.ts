import { daemonFetch } from '../../../api/http.ts';
// Only the vault id, a topology fingerprint and packed x/y pairs leave this
// module. The daemon stores the layout independently of the browser's port.
interface LayoutPoint { id: string; x?: number; y?: number; radius: number }
interface LayoutEdge { source: { id: string }; target: { id: string }; trunkWeight?: number }

export function layoutFingerprint(nodes: LayoutPoint[], edges: LayoutEdge[], recipe: string): string {
  let a = 2166136261, b = 5381;
  function add(field: string) {
    a = Math.imul(a ^ field.length, 16777619);
    b = Math.imul(b, 33) ^ field.length;
    for (let i = 0; i < field.length; i++) {
      const code = field.charCodeAt(i);
      a = Math.imul(a ^ code, 16777619);
      b = Math.imul(b, 33) ^ code;
    }
  }
  add(recipe);
  for (const node of nodes) {
    add(node.id);
    add(String(node.radius));
  }
  for (const edge of edges) {
    add(edge.source.id);
    add(edge.target.id);
    if (edge.trunkWeight !== undefined) add(String(edge.trunkWeight));
  }
  return [a, b].map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

const pendingWrites = new Map<string, Promise<void>>();
export type LayoutRequest = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class LayoutStore {
  private readonly url: string;
  private readonly request: LayoutRequest;
  constructor(vaultId: string, fingerprint: string, request: LayoutRequest = daemonFetch) {
    this.url = '/api/graph/' + encodeURIComponent(vaultId) + '/layout/' + fingerprint;
    this.request = request;
  }

  // null = absent/invalid, undefined = unavailable (do not overwrite on error).
  async load(count: number): Promise<Float32Array | null | undefined> {
    try {
      await pendingWrites.get(this.url);
      const response = await this.request(this.url, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      if (response.status === 204) return null;
      if (response.status !== 200) return undefined;
      const coords = new Float32Array(await response.arrayBuffer());
      return coords.length === count * 2 && coords.every(x => Number.isFinite(x) && Math.abs(x) <= 1e7)
        ? coords : null;
    } catch {
      return undefined;
    }
  }

  save(nodes: LayoutPoint[]): void {
    if (nodes.length === 0 || nodes.length > 131072) return;
    const coords = new Float32Array(nodes.length * 2);
    nodes.forEach((n, i) => {
      coords[i * 2] = n.x!;
      coords[i * 2 + 1] = n.y!;
    });
    // A shorter request must not overtake an earlier drag on the same scene.
    const url = this.url;
    const write = (pendingWrites.get(url) ?? Promise.resolve()).then(async () => {
      await this.request(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' },
        body: coords.buffer, signal: AbortSignal.timeout(5000) });
    }).catch(() => { /* A failed cache write never blocks interaction. */ });
    pendingWrites.set(url, write);
    void write.then(() => {
      if (pendingWrites.get(url) === write) pendingWrites.delete(url);
    });
  }
}
