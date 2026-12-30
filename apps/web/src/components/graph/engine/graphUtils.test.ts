import { describe, it } from 'node:test';
import assert from 'node:assert';
import { DARK_THEME, LIGHT_THEME } from '../types.ts';
import {
  clamp,
  easeCubicOut,
  dedupeEdges,
  makeAutoLinkStrength,
  computeFitTransform,
  greedyLabelLayout,
  tileIsolatedNodes,
  louvainCommunities,
  assignCommunityColors,
} from './graphUtils.ts';

/**
 * Unit tests for the graph engine's pure helpers.
 *
 * 这些函数从 pixiGraphEngine.ts 抽取，是边去重、力强度、相机适配的
 * 唯一实现——回归此文件即可守住引擎核心计算。
 */

// ── clamp ──

describe('clamp', () => {
  it('keeps values inside range untouched', () => {
    assert.strictEqual(clamp(5, 0, 10), 5);
    assert.strictEqual(clamp(0, 0, 10), 0);
    assert.strictEqual(clamp(10, 0, 10), 10);
  });

  it('clamps out-of-range values to the bounds', () => {
    assert.strictEqual(clamp(-3, 0, 10), 0);
    assert.strictEqual(clamp(42, 0, 10), 10);
  });
});

// ── easeCubicOut ──

describe('easeCubicOut', () => {
  it('maps endpoints exactly', () => {
    assert.strictEqual(easeCubicOut(0), 0);
    assert.strictEqual(easeCubicOut(1), 1);
  });

  it('is monotonic and front-loaded (fast start)', () => {
    const a = easeCubicOut(0.25);
    const b = easeCubicOut(0.5);
    const c = easeCubicOut(0.75);
    assert.ok(a < b && b < c, 'monotonic');
    // cubic-out at t=0.5 should already be past 0.75 of the distance
    assert.ok(b > 0.75, `expected ease(0.5) > 0.75, got ${b}`);
  });
});

// ── dedupeEdges ──

describe('dedupeEdges', () => {
  const exists = (keys: string[]) => {
    const s = new Set(keys);
    return (k: string) => s.has(k);
  };

  it('drops self-loops', () => {
    const out = dedupeEdges([{ source: 'a', target: 'a' }], exists(['a']));
    assert.deepStrictEqual(out, []);
  });

  it('drops edges with missing endpoints', () => {
    const out = dedupeEdges(
      [
        { source: 'a', target: 'ghost' },
        { source: 'ghost', target: 'b' },
        { source: 'a', target: 'b' },
      ],
      exists(['a', 'b']),
    );
    assert.deepStrictEqual(out, [{ source: 'a', target: 'b' }]);
  });

  it('dedupes undirected duplicates, keeping first direction', () => {
    const out = dedupeEdges(
      [
        { source: 'a', target: 'b' },
        { source: 'b', target: 'a' },
        { source: 'a', target: 'b' },
      ],
      exists(['a', 'b']),
    );
    assert.deepStrictEqual(out, [{ source: 'a', target: 'b' }]);
  });

  it('keeps distinct edges intact', () => {
    const out = dedupeEdges(
      [
        { source: 'a', target: 'b' },
        { source: 'b', target: 'c' },
      ],
      exists(['a', 'b', 'c']),
    );
    assert.strictEqual(out.length, 2);
  });
});

// ── makeAutoLinkStrength ──

describe('makeAutoLinkStrength', () => {
  it('returns 1/min(deg_s, deg_t) (d3 default)', () => {
    // hub "h" 连接 3 个叶子；叶子之间无连接
    const adjacency = new Map<string, Set<string>>([
      ['h', new Set(['l1', 'l2', 'l3'])],
      ['l1', new Set(['h'])],
      ['l2', new Set(['h'])],
      ['l3', new Set(['h'])],
    ]);
    const strength = makeAutoLinkStrength(adjacency);

    // hub→leaf：1/min(3,1) = 1（叶子侧度数 1 主导）
    assert.strictEqual(strength({ sourceKey: 'h', targetKey: 'l1' }), 1);
    // leaf→leaf（假想边）：1/min(1,1) = 1
    assert.strictEqual(strength({ sourceKey: 'l1', targetKey: 'l2' }), 1);
  });

  it('softens links between two hubs', () => {
    const adjacency = new Map<string, Set<string>>([
      ['h1', new Set(['a', 'b', 'c', 'h2'])],
      ['h2', new Set(['d', 'e', 'h1'])],
      ['a', new Set(['h1'])],
      ['b', new Set(['h1'])],
      ['c', new Set(['h1'])],
      ['d', new Set(['h2'])],
      ['e', new Set(['h2'])],
    ]);
    const strength = makeAutoLinkStrength(adjacency);
    // h1(deg4)–h2(deg3)：1/min(4,3) = 1/3 → hub 间连线变软
    assert.ok(Math.abs(strength({ sourceKey: 'h1', targetKey: 'h2' }) - 1 / 3) < 1e-9);
  });

  it('treats missing adjacency entries as degree 1 (no crash)', () => {
    const strength = makeAutoLinkStrength(new Map());
    assert.strictEqual(strength({ sourceKey: 'x', targetKey: 'y' }), 1);
  });

  it('weakens edges touching a super-hub (deg > 60) to 1/sqrt(max)', () => {
    // deg-683 超级 hub（资治通鉴的「源/索引」节点）：1/min(683,1)=1 → 会因 683 条强弹簧
    // 而把 hub 甩飞；改为 1/√683 让超级 hub 的连线成为弱约束。
    const adjacency = new Map<string, Set<string>>([
      ['hub', new Set(['l1', 'l2', 'l3', 'l4', 'l5'])],
      ['l1', new Set(['hub'])],
    ]);
    const strength = makeAutoLinkStrength(adjacency);
    // hub 只有 5 条边（degree 5 ≤ 60），仍是普通公式 1/min(5,1)=1
    assert.strictEqual(strength({ sourceKey: 'hub', targetKey: 'l1' }), 1);

    // 人为增大 hub 度数到 100，超出阈值 → 1/√100 = 0.1（而非 1/min=1）
    const hiAdj = new Map<string, Set<string>>([['hub', new Set<string>()]]);
    for (let i = 0; i < 100; i++) hiAdj.get('hub')!.add(`l${i}`);
    for (let i = 0; i < 100; i++) hiAdj.set(`l${i}`, new Set(['hub']));
    const hiStrength = makeAutoLinkStrength(hiAdj);
    assert.ok(Math.abs(hiStrength({ sourceKey: 'hub', targetKey: 'l0' }) - 1 / Math.sqrt(100)) < 1e-9);
  });
});

// ── computeFitTransform ──

describe('computeFitTransform', () => {
  it('centers the bounds on screen', () => {
    const { tx, ty, k } = computeFitTransform(
      { minX: -100, maxX: 100, minY: -50, maxY: 50 },
      800,
      600,
      80,
      0.05,
      8,
    );
    // 图中心 (0,0) 应映射到屏幕中心 (400,300)
    assert.ok(Math.abs(0 * k + tx - 400) < 1e-9);
    assert.ok(Math.abs(0 * k + ty - 300) < 1e-9);
  });

  it('fits the limiting dimension with padding', () => {
    // 宽 200 高 100 的图，屏幕 800×600，pad 80
    // 宽度约束：(800-160)/200 = 3.2；高度约束：(600-160)/100 = 4.4 → 取小
    const { k } = computeFitTransform(
      { minX: 0, maxX: 200, minY: 0, maxY: 100 },
      800,
      600,
      80,
      0.05,
      8,
    );
    assert.ok(Math.abs(k - 3.2) < 1e-9, `expected k=3.2, got ${k}`);
  });

  it('clamps k to kMin for huge graphs', () => {
    const { k } = computeFitTransform(
      { minX: 0, maxX: 100_000, minY: 0, maxY: 100_000 },
      800,
      600,
      80,
      0.05,
      8,
    );
    assert.strictEqual(k, 0.05);
  });

  it('clamps k to kMax for tiny graphs', () => {
    const { k } = computeFitTransform(
      { minX: 0, maxX: 1, minY: 0, maxY: 1 },
      800,
      600,
      80,
      0.05,
      8,
    );
    assert.strictEqual(k, 8);
  });

  it('handles degenerate bounds (zero-area) without NaN', () => {
    const { tx, ty, k } = computeFitTransform(
      { minX: 5, maxX: 5, minY: 5, maxY: 5 },
      800,
      600,
      80,
      0.05,
      8,
    );
    assert.ok(Number.isFinite(k) && Number.isFinite(tx) && Number.isFinite(ty));
  });
});

// ── greedyLabelLayout（Obsidian 式标签去重）──

describe('greedyLabelLayout', () => {
  const box = (x: number, y: number, w = 20, h = 10) => ({ x0: x, y0: y, x1: x + w, y1: y + h });

  it('shows all labels when none overlap', () => {
    const visible = greedyLabelLayout([box(0, 0), box(30, 0), box(0, 30)]);
    assert.deepStrictEqual(visible, [true, true, true]);
  });

  it('drops later labels that overlap an earlier (higher-priority) one', () => {
    // 第二个框与第一个重叠 → 被剔除；第三个独立 → 保留
    const visible = greedyLabelLayout([box(0, 0), box(5, 2), box(100, 100)]);
    assert.deepStrictEqual(visible, [true, false, true]);
  });

  it('transitively frees space: a dropped label does not occupy space', () => {
    // A=[0,20]×[0,10] 与 B=[5,25]×[2,12] 重叠（B 被剔除）；
    // C=[22,42]×[8,18] 与 B 重叠但 B 已不占位，与 A 不重叠 → C 显示
    const visible = greedyLabelLayout([box(0, 0), box(5, 2), box(22, 8)]);
    assert.deepStrictEqual(visible, [true, false, true]);
  });

  it('pinned labels always show even when overlapping, and occupy space', () => {
    // 焦点标签（pinned）互相允许重叠；后续普通标签与焦点标签重叠则被剔除
    const visible = greedyLabelLayout(
      [box(0, 0), box(2, 2), box(3, 3)],
      [true, true, false],
    );
    assert.deepStrictEqual(visible, [true, true, false]);
  });

  it('guarantees no two non-pinned visible boxes overlap', () => {
    const boxes = [
      box(0, 0), box(10, 0), box(20, 0), box(30, 0), box(5, 5), box(15, 5), box(40, 40),
    ];
    const visible = greedyLabelLayout(boxes);
    const shown = boxes.filter((_, i) => visible[i]);
    for (let i = 0; i < shown.length; i++) {
      for (let j = i + 1; j < shown.length; j++) {
        const a = shown[i]!;
        const b = shown[j]!;
        const overlaps = a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        assert.ok(!overlaps, `boxes ${i} and ${j} overlap among visible labels`);
      }
    }
  });

  it('touching boxes (shared edge) do not count as overlap', () => {
    const visible = greedyLabelLayout([box(0, 0), box(20, 0)]);
    assert.deepStrictEqual(visible, [true, true]);
  });
});

// ── tileIsolatedNodes（degree0 外围平铺）──

describe('tileIsolatedNodes', () => {
  const mk = (id: string, x: number, y: number, degree: number) => ({ id, x, y, degree });

  it('returns positions only for degree-0 nodes', () => {
    const nodes = [
      mk('hub', 0, 0, 5),
      mk('leaf', 10, 0, 1),
      mk('iso1', 0, 0, 0),
      mk('iso2', 0, 0, 0),
    ];
    const tiled = tileIsolatedNodes(nodes);
    assert.ok(tiled.has('iso1'));
    assert.ok(tiled.has('iso2'));
    assert.strictEqual(tiled.has('hub'), false);
    assert.strictEqual(tiled.has('leaf'), false);
  });

  it('returns empty map when there are no isolated nodes', () => {
    const nodes = [mk('hub', 0, 0, 5), mk('leaf', 10, 0, 1)];
    assert.strictEqual(tileIsolatedNodes(nodes).size, 0);
  });

  it('places isolated nodes on a ring outside the connected centroid', () => {
    const nodes = [
      mk('hub', 0, 0, 5),
      mk('a', -20, 0, 1),
      mk('b', 20, 0, 1),
      mk('iso1', 0, 0, 0),
      mk('iso2', 0, 0, 0),
    ];
    const tiled = tileIsolatedNodes(nodes);
    // 连接节点质心 ≈ (0,0)，外围半径 ≥ RING_IN_FACTOR × 包围半径 → 应明显偏离 0
    for (const p of tiled.values()) {
      assert.ok(Math.hypot(p.x, p.y) > 1, 'isolated node should be offset from centroid');
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    }
    // 无连接节点时退化为绝对小圈，也应有非零偏移
  });

  it('falls back to a small ring when there are no connected nodes', () => {
    const nodes = [mk('iso1', 0, 0, 0), mk('iso2', 0, 0, 0)];
    const tiled = tileIsolatedNodes(nodes);
    assert.strictEqual(tiled.size, 2);
    for (const p of tiled.values()) assert.ok(Math.hypot(p.x, p.y) >= 1);
  });
});

// ── H3 Task 2：配方单一来源（contracts）——防漂移钉 ──
import { GRAPH_LAYOUT_RECIPE, collideRadiusValue as contractsCollideRadiusValue } from '@molio/contracts';
import { SUPER_HUB_DEGREE, COLLIDE_RADIUS_MULT, COLLIDE_PAD, COLLIDE_MAX, collideRadiusValue } from './graphUtils.ts';

describe('配方单一来源（contracts）', () => {
  it('SUPER_HUB_DEGREE 与 COLLIDE_* 常量与 contracts recipe 一致（漂移即红）', () => {
    assert.equal(SUPER_HUB_DEGREE, GRAPH_LAYOUT_RECIPE.superHubDegree);
    assert.equal(COLLIDE_RADIUS_MULT, GRAPH_LAYOUT_RECIPE.collideMult);
    assert.equal(COLLIDE_PAD, GRAPH_LAYOUT_RECIPE.collidePad);
    assert.equal(COLLIDE_MAX, GRAPH_LAYOUT_RECIPE.collideMax);
  });

  it('collideRadiusValue 是 contracts 实现的 re-export（同一函数对象，非复制品）', () => {
    assert.strictEqual(collideRadiusValue, contractsCollideRadiusValue);
  });
});

describe('louvainCommunities', () => {
  it('separates two cliques connected by a single weak bridge', () => {
    const ids = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4'];
    const edges = [
      { source: 'a1', target: 'a2' }, { source: 'a1', target: 'a3' }, { source: 'a1', target: 'a4' },
      { source: 'a2', target: 'a3' }, { source: 'a2', target: 'a4' }, { source: 'a3', target: 'a4' },
      { source: 'b1', target: 'b2' }, { source: 'b1', target: 'b3' }, { source: 'b1', target: 'b4' },
      { source: 'b2', target: 'b3' }, { source: 'b2', target: 'b4' }, { source: 'b3', target: 'b4' },
      { source: 'a1', target: 'b1' },
    ];
    const comm = louvainCommunities(ids, edges);
    assert.strictEqual(comm.get('a1'), comm.get('a2'));
    assert.strictEqual(comm.get('b1'), comm.get('b2'));
    assert.notStrictEqual(comm.get('a1'), comm.get('b1'));
  });

  it('ignores unknown endpoints and self-loops deterministically', () => {
    const comm = louvainCommunities(['a', 'b', 'c'], [
      { source: 'a', target: 'b' },
      { source: 'a', target: 'ghost' },
      { source: 'c', target: 'c' },
    ]);
    assert.strictEqual(comm.get('a'), comm.get('b'));
    assert.notStrictEqual(comm.get('a'), comm.get('c'));
  });

  it('keeps planted communities intact across Louvain passes (m2 self-loop invariant)', () => {
    // 两个各 30 节点的稠密社团（确定性 PRNG，组内边概率 0.35、跨组 0.01）：
    // 若聚合层对角线权重被重复乘 2，第 1 层 m2 膨胀会使跨子团合并增益恒负，社团会碎裂。
    let seed = 6;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const ids = Array.from({ length: 60 }, (_, i) => `n${i}`);
    const edges: { source: string; target: string }[] = [];
    for (let i = 0; i < 60; i++) {
      for (let j = i + 1; j < 60; j++) {
        const sameGroup = (i < 30) === (j < 30);
        if (rand() < (sameGroup ? 0.35 : 0.01)) {
          edges.push({ source: ids[i]!, target: ids[j]! });
        }
      }
    }
    const comm = louvainCommunities(ids, edges);
    assert.strictEqual(new Set(comm.values()).size, 2, 'planted 2-community graph must converge to 2 communities');
    const cA = comm.get('n0');
    const cB = comm.get('n30');
    assert.notStrictEqual(cA, cB);
    const sameA = ids.slice(0, 30).filter((id) => comm.get(id) === cA).length;
    const sameB = ids.slice(30).filter((id) => comm.get(id) === cB).length;
    assert.ok(sameA >= 28 && sameB >= 28, `expected clean split (>=28/30 each), got ${sameA}, ${sameB}`);
  });
});

describe('assignCommunityColors', () => {
  it('调色板用尽后仍优先避开强邻居，不让无连边社区把所有色距压成零', () => {
    for (const { communityPalette } of [LIGHT_THEME, DARK_THEME]) {
      const last = communityPalette.length;
      const comm = new Map(Array.from({ length: last + 1 }, (_, i) => ['c' + i, i] as const));
      const colors = assignCommunityColors(comm, [{ source: 'c0', target: 'c' + last, weight: 100 }], communityPalette);
      assert.notEqual(colors.get(0), colors.get(last));
    }
  });

  it('所有色均有相邻社区时，只复用总连接权重最低的邻居颜色', () => {
    const comm = new Map([['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
    const colors = assignCommunityColors(comm, [
      { source: 'a', target: 'd', weight: 5 },
      { source: 'b', target: 'd', weight: 7 },
      { source: 'c', target: 'd', weight: 4 },
    ], ['#000000', '#FFFFFF']);
    assert.equal(colors.get(0), colors.get(2));
    assert.notEqual(colors.get(0), colors.get(1));
    assert.equal(colors.get(3), colors.get(1));
  });

  it('gives adjacent communities perceptually distant colors', () => {
    const comm = new Map([['c1', 0], ['c2', 1]]);
    const palette = ['#0000FF', '#8888FF', '#FF0000', '#00FF00'];
    const assign = assignCommunityColors(comm, [{ source: 'c1', target: 'c2', weight: 5 }], palette);
    assert.strictEqual(assign.get(0), 0);
    assert.strictEqual(assign.get(1), 3);
  });

  it('weighs stronger community links higher when picking colors', () => {
    const palette = ['#000000', '#FFFFFF', '#F0F0F0', '#101010'];
    const comm = new Map([['a', 0], ['b', 1], ['c', 2]]);
    const edges = [
      { source: 'a', target: 'c', weight: 10 },
      { source: 'b', target: 'c', weight: 1 },
    ];
    const assign = assignCommunityColors(comm, edges, palette);
    assert.strictEqual(assign.get(0), 0);
    assert.strictEqual(assign.get(1), 1);
    assert.strictEqual(assign.get(2), 2);
  });

  it('reuses palette colors cleanly when communities outnumber palette', () => {
    const comm = new Map([['n0', 0], ['n1', 1], ['n2', 2], ['n3', 3]]);
    const palette = ['#000000', '#777777', '#FFFFFF'];
    const assign = assignCommunityColors(comm, [], palette);
    assert.deepStrictEqual([0, 1, 2].map((c) => assign.get(c)), [0, 2, 1]);
    assert.strictEqual(assign.get(3), 0);
  });

  it('handles #RGB shorthand and invalid hex strings without NaN crashes', () => {
    const comm = new Map([['a', 0], ['b', 1], ['c', 2]]);
    const assign = assignCommunityColors(comm, [{ source: 'a', target: 'b', weight: 2 }], ['#000', '#FFF', 'not-a-hex']);
    assert.strictEqual(assign.size, 3);
    for (const idx of assign.values()) {
      assert.ok(idx >= 0 && idx < 3, `expected valid palette index, got ${idx}`);
    }
  });
});
