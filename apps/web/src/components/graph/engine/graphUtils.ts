/**
 * graphUtils — 图谱引擎的纯函数集合（零 pixi/d3 依赖，可 node:test 直测）。
 *
 * 从 pixiGraphEngine.ts 抽取的无副作用计算：边去重、自动连线强度、
 * fit 视口变换、缓动与数值钳制。引擎只做胶水调用，逻辑以此文件为准。
 */

import { GRAPH_LAYOUT_RECIPE, autoLinkStrength } from '@molio/contracts';

export interface EdgeLike {
  source: string;
  target: string;
}

/** 数值钳制到 [min, max] */
export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** easeCubicOut：1 - (1-t)^3，起始快、收尾缓 */
export function easeCubicOut(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/**
 * 边清洗：去自环、去无效端点、无向去重（A→B 与 B→A 视为同一条）。
 *
 * @param edges 原始边列表
 * @param nodeExists 端点存在性判断（通常传 nodeByKey.has）
 * @returns 清洗后的边（保留首次出现方向）
 */
export function dedupeEdges(edges: EdgeLike[], nodeExists: (key: string) => boolean): EdgeLike[] {
  const seen = new Set<string>();
  const out: EdgeLike[] = [];
  for (const e of edges) {
    if (e.source === e.target) continue;
    if (!nodeExists(e.source) || !nodeExists(e.target)) continue;
    const id = e.source < e.target ? `${e.source} ${e.target}` : `${e.target} ${e.source}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(e);
  }
  return out;
}

/**
 * 超级 hub 度数阈值：度数超过它的一条边会被按 1/√deg 减弱。
 * 普通图（度数 ≤ 阈值）完全不变；但像资治通鉴里 deg-683 的「源/索引」节点，
 * 其 683 条 1/min(deg)=1 的强弹簧会在任何拖拽扰动下把 hub 甩飞（实测 3350u 瞬移）。
 * 用 1/√max 把这种超级 hub 的连线收敛到弱约束，不让单个节点成为「力放大镜」。
 */
export const SUPER_HUB_DEGREE = GRAPH_LAYOUT_RECIPE.superHubDegree;

/**
 * d3 forceLink 默认强度公式：1 / min(deg_source, deg_target)。
 * hub（高度数节点）的连线自动变软，避免把邻居拽成一团。
 * 仅当一端是超级 hub（度数 > SUPER_HUB_DEGREE）时改为 1/√max，压制极端 hub 的漂移放大。
 *
 * @param adjacency 邻接表（key → 邻居集合）
 * @returns 可直接传给 forceLink().strength() 的函数
 */
export function makeAutoLinkStrength(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): (l: { sourceKey: string; targetKey: string }) => number {
  // 公式本体在 contracts.autoLinkStrength（daemon 预跑共用同一语义）
  return (l) =>
    autoLinkStrength(adjacency.get(l.sourceKey)?.size ?? 1, adjacency.get(l.targetKey)?.size ?? 1);
}

export interface Bounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Obsidian 式标签去重：按优先级（输入顺序，越靠前越优先）贪心放置，
 * 与已放置标签重叠的条目被剔除——任何缩放级别下可见标签永不重叠。
 *
 * @param boxes 标签包围盒，按优先级降序
 * @param pinned 各条目是否「钉住」（焦点相关标签：互相允许重叠且总是显示，
 *        同时占据空间、剔除与之重叠的普通标签）
 * @returns 与输入等长的显示标志数组
 */
export function greedyLabelLayout(boxes: LabelBox[], pinned?: boolean[]): boolean[] {
  const placed: LabelBox[] = [];
  const visible: boolean[] = new Array(boxes.length).fill(false);
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    const pin = pinned?.[i] ?? false;
    let collides = false;
    for (const p of placed) {
      if (b.x0 < p.x1 && b.x1 > p.x0 && b.y0 < p.y1 && b.y1 > p.y0) {
        collides = true;
        break;
      }
    }
    if (pin || !collides) {
      visible[i] = true;
      placed.push(b);
    }
  }
  return visible;
}

/**
 * 由节点包围盒计算「全图适配」视口变换（screen = graph * k + t）。
 * 保持宽高比，四周留 pad 像素边距，k 钳制到 [kMin, kMax]。
 */
export function computeFitTransform(
  bounds: Bounds,
  screenW: number,
  screenH: number,
  pad: number,
  kMin: number,
  kMax: number,
): { tx: number; ty: number; k: number } {
  const bw = Math.max(bounds.maxX - bounds.minX, 1);
  const bh = Math.max(bounds.maxY - bounds.minY, 1);
  const k = clamp(Math.min((screenW - pad * 2) / bw, (screenH - pad * 2) / bh), kMin, kMax);
  const tx = screenW / 2 - ((bounds.minX + bounds.maxX) / 2) * k;
  const ty = screenH / 2 - ((bounds.minY + bounds.maxY) / 2) * k;
  return { tx, ty, k };
}

// ── 平铺输入 ──

/** 孤立平铺输入：需带坐标与度数（孤立判定用）。 */
export interface GraphDegreeNode {
  id: string;
  x: number;
  y: number;
  degree: number;
}

// ── 孤立节点外围平铺（对齐 Obsidian CoSE 的 tile）──
// force 无法把 degree=0 节点排成规整结构：它们没有边约束，只受向心力与弱排斥力，
// 最终随机散布。这里以连接节点质心为中心，从中心簇外缘（rIn≈1.3×包围半径）起，
// 用黄金角螺旋（phyllotaxis）按**固定点间距**向外排成均匀密点云——不用同心环
// （各环角度对齐会产生放射状辐条）。点间距与中心簇尺度挂钩（≈0.15×包围半径），
// 使外围密度始终与中心簇协调。
//
// 为什么固定间距而非固定环带面积撒点：后者环带面积由包围半径定、与孤立点数无关，
// n 不够填满时就稀疏、还露出螺旋臂条纹。固定间距下外径随 n 自适应——n 少环带窄
// （密且中心占比高），n 多外径按 sqrt(n) 慢增长，故无需硬封顶。
//
// 布局时（或拖拽全流动解锁后重铺时）调用：外围节点用 fx/fy 固定，不被后续力模拟拉回。

/** 外围点云内缘相对连接簇包围半径的倍数（在中心簇外留空隙）。 */
const RING_IN_FACTOR = 1.3;

/**
 * 把 degree=0 节点平铺成围绕连接节点簇的外围圆环。
 * 必须在力模拟收敛后调用（用收敛后的连接节点位置计算质心/半径）。
 * @returns 仅含 degree=0 节点的目标位置；无孤立节点时返回空 Map。
 */
export function tileIsolatedNodes(
  nodes: Readonly<GraphDegreeNode[]>,
): Map<string, { x: number; y: number }> {
  const connected = nodes.filter((n) => n.degree > 0);
  const isolated = nodes.filter((n) => n.degree === 0);
  if (isolated.length === 0) return new Map();

  // 连接节点质心
  let cx = 0;
  let cy = 0;
  for (const n of connected) {
    cx += n.x;
    cy += n.y;
  }
  if (connected.length > 0) {
    cx /= connected.length;
    cy /= connected.length;
  }

  // 连接节点「典型」包围半径：用 90 分位距离而非最大值。少数被长边甩远的离群点
  // 会把 max 撑得巨大、把环带带飞——曾退化成分到 2 个的水平直线。分位数对离群稳健。
  const dists: number[] = [];
  for (const n of connected) dists.push(Math.hypot(n.x - cx, n.y - cy));
  dists.sort((a, b) => a - b);
  const maxR =
    dists.length === 0
      ? 0
      : dists.length < 10
        ? dists[dists.length - 1]!
        : dists[Math.floor(dists.length * 0.9)]!;

  // 内缘：在中心簇之外留一点空隙；无连接节点时退化为绝对小圈。
  const rIn = connected.length > 0 ? Math.max(maxR * RING_IN_FACTOR, 18) : 24;
  // 点间距与中心簇尺度挂钩（maxR 大 → 中心簇节点间距大 → 外围也疏一点），密度协调。
  const spacing = Math.max(8, maxR * 0.15);

  // 黄金角螺旋（向日葵籽排布）：角度按黄金角旋转、半径按面积外扩（r² 每点增加 spacing²）。
  // 形成均匀密点云——无圈痕、无放射状辐条。
  const n = isolated.length;
  const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
  const rIn2 = rIn * rIn;
  const step = spacing * spacing;
  const out = new Map<string, { x: number; y: number }>();
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt(rIn2 + i * step);
    const angle = i * GOLDEN_ANGLE;
    const id = isolated[i]!.id;
    out.set(id, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
  }
  return out;
}

// ── collide 半径公式（单一来源 = @molio/contracts；引擎 collideRadius 消费）──

/** collide 半径 = 绘制半径 × MULT + PAD（远看均布、放大后彼此分离），封顶 COLLIDE_MAX。 */
export const COLLIDE_RADIUS_MULT = GRAPH_LAYOUT_RECIPE.collideMult;
export const COLLIDE_PAD = GRAPH_LAYOUT_RECIPE.collidePad;
export const COLLIDE_MAX = GRAPH_LAYOUT_RECIPE.collideMax;

/** 纯函数形式（引擎侧按 SimNode 取 d.radius 后调用）。
 *  实现自 H3 起在 contracts（daemon 预跑共用）；此处 re-export 保持既有导入点不变。 */
export { collideRadiusValue } from '@molio/contracts';

// ── Louvain 社区发现（仅无后端 communities 数据时的前端兜底，如局部图 / 小库）──

/**
 * 确定性 Louvain 社区划分（无向图，纯函数）。
 * @returns key → 社区编号（0 = 最大社区）；无边时每个节点自成社区。
 */
export function louvainCommunities(ids: string[], edges: EdgeLike[]): Map<string, number> {
  const out = new Map<string, number>();
  const n = ids.length;
  if (n === 0) return out;
  const index = new Map(ids.map((id, i) => [id, i] as const));

  type WAdj = Map<number, number>[];
  let adj: WAdj = Array.from({ length: n }, () => new Map());
  for (const e of edges) {
    const s = index.get(e.source);
    const t = index.get(e.target);
    if (s === undefined || t === undefined || s === t) continue;
    adj[s]!.set(t, (adj[s]!.get(t) ?? 0) + 1);
    adj[t]!.set(s, (adj[t]!.get(s) ?? 0) + 1);
  }

  let membership: number[] = Array.from({ length: n }, (_, i) => i);
  let size = n;
  let comm: number[] = Array.from({ length: size }, (_, i) => i);

  for (let level = 0; level < 32; level++) {
    const deg = new Array<number>(size).fill(0);
    let m2 = 0;
    for (let i = 0; i < size; i++) {
      let d = 0;
      // newAdj 聚合时同一无向内部边已从 i→j 和 j→i 双向累加到对角线，
      // 对角线权重本身即 2×内部边权和，故此处一律直接累加 w（不能再乘 2，否则 m2 膨胀导致多层合并失效）。
      for (const [, w] of adj[i]!) d += w;
      deg[i] = d;
      m2 += d;
    }
    if (m2 === 0) break;

    const commTot = new Map<number, number>();
    for (let i = 0; i < size; i++) commTot.set(comm[i]!, (commTot.get(comm[i]!) ?? 0) + deg[i]!);

    let moved = false;
    let movedInPass = true;
    const MAX_PASSES = 100;
    let pass = 0;
    while (movedInPass && pass++ < MAX_PASSES) {
      movedInPass = false;
      for (let i = 0; i < size; i++) {
        const ci = comm[i]!;
        const ki = deg[i]!;
        if (ki === 0) continue;

        const neigh = new Map<number, number>();
        for (const [j, w] of adj[i]!) {
          if (j === i) continue;
          neigh.set(comm[j]!, (neigh.get(comm[j]!) ?? 0) + w);
        }

        commTot.set(ci, (commTot.get(ci) ?? 0) - ki);
        let bestC = ci;
        let bestGain = (neigh.get(ci) ?? 0) - (ki * (commTot.get(ci) ?? 0)) / m2;
        for (const [c, wIn] of neigh) {
          if (c === ci) continue;
          const gain = wIn - (ki * (commTot.get(c) ?? 0)) / m2;
          if (gain > bestGain + 1e-12) {
            bestGain = gain;
            bestC = c;
          }
        }
        commTot.set(bestC, (commTot.get(bestC) ?? 0) + ki);
        if (bestC !== ci) {
          comm[i] = bestC;
          moved = true;
          movedInPass = true;
        }
      }
    }

    if (!moved) break;

    const remap = new Map<number, number>();
    for (let i = 0; i < size; i++) {
      const c = comm[i]!;
      if (!remap.has(c)) remap.set(c, remap.size);
    }
    const newSize = remap.size;
    if (newSize === size) break;

    const newAdj: WAdj = Array.from({ length: newSize }, () => new Map());
    for (let i = 0; i < size; i++) {
      const ci = remap.get(comm[i]!)!;
      for (const [j, w] of adj[i]!) {
        const cj = remap.get(comm[j]!)!;
        newAdj[ci]!.set(cj, (newAdj[ci]!.get(cj) ?? 0) + w);
      }
    }
    for (let k = 0; k < n; k++) membership[k] = remap.get(comm[membership[k]!]!)!;
    adj = newAdj;
    size = newSize;
    comm = Array.from({ length: size }, (_, i) => i);
  }

  const groups = new Map<number, number[]>();
  membership.forEach((c, i) => {
    const g = groups.get(c);
    if (g) g.push(i);
    else groups.set(c, [i]);
  });
  const sorted = [...groups.values()].sort((a, b) => b.length - a.length || a[0]! - b[0]!);
  sorted.forEach((members, rank) => {
    for (const i of members) out.set(ids[i]!, rank);
  });
  return out;
}

// ── 社区配色（CIELAB 感知距离贪心避碰）──

function hexToLab(hex: string): readonly [number, number, number] {
  let raw = hex.trim();
  if (raw.startsWith('#')) raw = raw.slice(1);
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    raw = raw[0]! + raw[0]! + raw[1]! + raw[1]! + raw[2]! + raw[2]!;
  }
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) {
    return [0, 0, 0];
  }
  const chan = (i: number) => {
    const c = parseInt(raw.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = [chan(0), chan(2), chan(4)];
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * 社区编号 → 调色板下标（规避相邻社区撞色，确定性）。
 * 支持按跨社区边数折算权重（相邻且连接越强，要求颜色感知距离越远）。
 */
export function assignCommunityColors(
  nodeCommunity: ReadonlyMap<string, number>,
  edges: ReadonlyArray<{ source: string; target: string; weight?: number }>,
  palette: readonly string[],
): Map<number, number> {
  const out = new Map<number, number>();
  const ranks = [...new Set(nodeCommunity.values())].filter((c) => c >= 0).sort((a, b) => a - b);
  if (ranks.length === 0 || palette.length === 0) return out;

  const adjW = new Map<number, Map<number, number>>();
  for (const e of edges) {
    const a = nodeCommunity.get(e.source) ?? -1;
    const b = nodeCommunity.get(e.target) ?? -1;
    if (a < 0 || b < 0 || a === b) continue;
    const w = e.weight && e.weight > 0 ? e.weight : 1;
    for (const [x, y] of [[a, b], [b, a]] as const) {
      const m = adjW.get(x) ?? new Map<number, number>();
      m.set(y, (m.get(y) ?? 0) + w);
      adjW.set(x, m);
    }
  }

  const labs = palette.map(hexToLab);
  const colorDist = (i: number, j: number) => {
    const p = labs[i]!;
    const q = labs[j]!;
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  };

  const useCount = new Array<number>(palette.length).fill(0);
  const usedColors = new Map<number, number>();
  const REUSE_MIN_RATIO = 0.5;
  for (const c of ranks) {
    // 先看已经上色的真实邻居。把无连线社区也计入最小色距，会让色板
    // 用完后所有候选都得 0 分。没有已上色邻居时才按全局色距分散。
    const neighbors = new Map<number, number>();
    for (const [n, weight] of adjW.get(c) ?? []) {
      const index = out.get(n);
      if (index !== undefined) neighbors.set(index, (neighbors.get(index) ?? 0) + weight);
    }
    const compare = neighbors.size ? neighbors : usedColors;
    let best = -1;
    let bestScore = -Infinity;
    let bestUnused = -1;
    let bestUnusedScore = -Infinity;
    for (let i = 0; i < palette.length; i++) {
      let score = Infinity;
      for (const [ni, w] of compare) {
        score = Math.min(score, colorDist(i, ni) / w);
      }
      // 当所有颜色都已出现在邻居中时，优先复用连接权重最小的一种。
      if (neighbors.has(i)) score = -neighbors.get(i)!;
      const better = (cur: number, curScore: number) =>
        score > curScore + 1e-9 ||
        ((score === curScore || Math.abs(score - curScore) <= 1e-9) &&
          (cur < 0 || useCount[i]! < useCount[cur]!));
      if (better(best, bestScore)) {
        best = i;
        bestScore = score;
      }
      if (useCount[i] === 0 && better(bestUnused, bestUnusedScore)) {
        bestUnused = i;
        bestUnusedScore = score;
      }
    }
    const pick = bestUnused >= 0 && bestUnusedScore >= bestScore * REUSE_MIN_RATIO ? bestUnused : best;
    out.set(c, pick);
    usedColors.set(pick, 1);
    useCount[pick]!++;
  }
  return out;
}
