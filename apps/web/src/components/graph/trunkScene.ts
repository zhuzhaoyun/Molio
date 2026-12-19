/**
 * trunk 视图纯逻辑层（T2）——GraphData → TrunkScene 派生、生效条件判定、渲染公式。
 *
 * 设计 docs/2026-11-15-graph-trunk-view-design.md §4.2 + roadmap
 * docs/2026-11-18-graph-experience-roadmap.md H1（代拍决策）。
 * 纯函数无 Pixi 依赖（node:test 直测）；引擎层（pixiGraphEngine trunk 模式）与
 * GraphPage 只消费这里的产物，不重复口径。
 */
import type { GraphData, GraphNode, GraphScope } from '@molio/contracts';
import { NODE_TYPE_COLORS } from './types.ts';

export interface TrunkHub {
  key: string;
  label: string;
  path: string;
  nodeType?: string;
  /** 真实边度数（两端节点存在且非死链幻影——与 daemon graph-communities 同口径） */
  linkCount: number;
}

export interface TrunkCluster {
  id: string;
  label: string;
  size: number;
  memberIds: string[];
  /** 子域（递归分级，深度 ≤2）：仅超上限大簇携带；旧 payload 缺省 = 平面渲染（fail-open） */
  children?: TrunkCluster[];
}

export interface TrunkLink {
  source: string;
  target: string;
  weight: number;
}

export interface TrunkScene {
  hubs: TrunkHub[];
  clusters: TrunkCluster[];
  links: TrunkLink[];
  crumbCount: number;
  quality: 'ok' | 'degenerate';
  /** 「其他」容器+溢出占非 hub 输入比例（0-1，degenerate 判据②数值）；旧 payload 缺省 */
  otherHeldShare?: number;
}

/** communities 缺失或 clusters 空 → null（fail-open：调用方走全量现状） */
export function buildTrunkScene(graph: GraphData): TrunkScene | null {
  const c = graph.communities;
  if (!c || c.clusters.length === 0) return null;

  const nodeByKey = new Map<string, GraphNode>();
  for (const n of graph.nodes) nodeByKey.set(n.key, n);

  // hub 真实度数：防御口径同 daemon（边端点不存在或任一端死链幻影 → 不计）
  const degree = new Map<string, number>();
  for (const e of graph.edges) {
    const s = nodeByKey.get(e.source);
    const t = nodeByKey.get(e.target);
    if (!s || !t || s.deadLink || t.deadLink) continue;
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }

  const hubs: TrunkHub[] = [];
  for (const id of c.hubIds) {
    const n = nodeByKey.get(id);
    if (!n) continue; // 防御：hubId 引用不存在（脏数据）
    hubs.push({
      key: n.key,
      label: n.label,
      path: n.path,
      nodeType: n.nodeType,
      linkCount: degree.get(id) ?? 0,
    });
  }

  return {
    hubs,
    clusters: c.clusters.map(function toTrunkCluster(x: {
      id: string;
      label: string;
      size: number;
      memberIds: string[];
      children?: unknown;
    }): TrunkCluster {
      const base: TrunkCluster = { id: x.id, label: x.label, size: x.size, memberIds: x.memberIds };
      if (Array.isArray(x.children)) base.children = x.children.map(toTrunkCluster);
      return base;
    }),
    links: filterTrunkLinks(c.links.map((l) => ({ source: l.source, target: l.target, weight: l.weight }))),
    crumbCount: c.crumbCount,
    quality: c.quality,
    otherHeldShare: c.otherHeldShare,
  };
}

/** 全量视图可读上限（round 6 分治横幅）：节点数超过它的库全量本身不可读（几千点的
 *  原图一团乱麻），trunk 才是唯一可读视图——此时 degenerate 横幅不再劝「切换全量
 *  查看原图」，改纯告知百分比。 */
export const FULL_VIEW_READABLE_MAX = 1200;

/** degenerate 横幅分治（真机 round 6 拍板：按库规模）：
 *  - null：quality ok → 不显示（现状）
 *  - 'advice'：库可全量读（节点 ≤ FULL_VIEW_READABLE_MAX）→ 保留「建议切换全量查看原图」
 *  - 'info'：巨库 → 纯告知（百分比文案；share 缺省由调用方落兜底文案） */
export function degenerateBannerKind(
  quality: TrunkScene['quality'],
  nodeCount: number,
): 'advice' | 'info' | null {
  if (quality !== 'degenerate') return null;
  return nodeCount <= FULL_VIEW_READABLE_MAX ? 'advice' : 'info';
}

// ─── 嵌套子域（进入式导航 T3：就地排布/质心校正机器已删——children 只作为
//     「复合簇可进入」的信号与搜索拍平的数据源消费）───

/** 子域标签预算：按 size 降序前 5 常显，其余「+K」计数（hover 浮现完整名走 labelLod forceShow） */
export const CHILD_LABEL_BUDGET = 5;

export interface ChildLabelBudget {
  /** 常显标签的子域 id（size 降序前 N，同 size 按 id 字典序稳定） */
  visible: string[];
  /** 未显示标签的子域数（渲染「+K」） */
  overflow: number;
}

export function budgetChildLabels(children: readonly TrunkCluster[], max = CHILD_LABEL_BUDGET): ChildLabelBudget {
  const sorted = [...children].sort((a, b) => (b.size - a.size || (a.id < b.id ? -1 : 1)));
  const visible = sorted.slice(0, max).map((c) => c.id);
  return { visible, overflow: Math.max(0, children.length - visible.length) };
}

/** 深 id 解析（c1 / c1.2 / c1.2.3）：顶层与全部后代里找；不存在 → null */
export function findClusterDeep(clusters: readonly TrunkCluster[], id: string): TrunkCluster | null {
  for (const c of clusters) {
    if (c.id === id) return c;
    if (c.children) {
      const found = findClusterDeep(c.children, id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 嵌套 id → 一级簇 id（'c1.2' → 'c1'；'c1' → 'c1'）。**blob 节点身份恒为一级 id**
 * （终审 Critical #1/#2/#3 的单一修法：引擎/页面一律经此归一，不再手写 includes+slice）。
 */
export function topIdOf(clusterId: string): string {
  const i = clusterId.indexOf('.');
  return i === -1 ? clusterId : clusterId.slice(0, i);
}

/** 搜索候选拍平（换核设计 §五·搜索联动 + 验收反馈：命名简洁）：顶层 + 子域。
 * 子域主标签 = 子域名（不带父前缀）；**跨父簇重名**才带「父 › 子」消歧——
 * 簇名改「类别 · 代表篇」后自带「 · 」，旧的「父·子」会连成一串（面包屑同款 ›）。 */
export function flattenSearchableClusters(
  clusters: readonly TrunkCluster[],
): Array<{ id: string; label: string; size: number }> {
  const raw: Array<{ id: string; label: string; base: string; parent: string; size: number }> = [];
  for (const c of clusters) {
    for (const ch of c.children ?? []) {
      raw.push({ id: ch.id, label: ch.label, base: ch.label, parent: c.label, size: ch.size });
    }
  }
  const nameCounts = new Map<string, number>();
  for (const r of raw) nameCounts.set(r.base, (nameCounts.get(r.base) ?? 0) + 1);
  const out: Array<{ id: string; label: string; size: number }> = [];
  let ci = 0;
  for (const c of clusters) {
    out.push({ id: c.id, label: c.label, size: c.size });
    for (const ch of c.children ?? []) {
      const r = raw[ci++]!;
      out.push({
        id: r.id,
        label: (nameCounts.get(r.base) ?? 0) > 1 ? `${r.parent} › ${r.base}` : r.base,
        size: r.size,
      });
    }
  }
  return out;
}

// ─── 画布簇标签截断（簇命名「类别 · 代表篇」防挤占；设计 §4.3.1）───

/** 画布簇名显示上限（显示列：CJK 全角区 2 列、其余 1 列）。#471 合并后六个验证库
 *  最长 32 列无一超限——此上限是防其他库出现长名挤掉邻居标签的保险。数据里的
 *  label 恒为全名（面包屑/浮卡/搜索用全名），只截画布显示。 */
export const TRUNK_LABEL_MAX_COLS = 32;
/** 省略号（单字形，占 1-2 列由实现内的宽度口径统一处理） */
const TRUNCATE_ELLIPSIS = '…';

/** 显示宽度：CJK 统一表意区及之后（>0x2E7F，含扩展 A/B、兼容表意）算 2 列，其余 1 列 */
export function trunkLabelCols(s: string): number {
  let cols = 0;
  for (const ch of s) cols += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  return cols;
}

/** 超 max 列截断加省略号（截断体 + 「…」总宽 ≤ max）；未超限原样返回 */
export function truncateTrunkLabel(s: string, max: number = TRUNK_LABEL_MAX_COLS): string {
  if (trunkLabelCols(s) <= max) return s;
  const ellipsisCols = trunkLabelCols(TRUNCATE_ELLIPSIS);
  let cols = 0;
  let cut = 0;
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const w = chars[i]!.charCodeAt(0) > 0x2e7f ? 2 : 1;
    if (cols + w > max - ellipsisCols) break;
    cols += w;
    cut = i + 1;
  }
  return chars.slice(0, cut).join('') + TRUNCATE_ELLIPSIS;
}

// ─── 聚合边 LOD（验收反馈：40+ 簇形态下 883 条全画 → 凌乱遮挡）───

export interface TrunkLinkFilterOptions {
  /** 低于此 weight 的聚合边不画（单条边的弱关系在全量视图看） */
  minWeight?: number;
  /** 每簇最多保留的第 N 强聚合边（两端任一端计入即保留；0 = 不限） */
  perClusterTop?: number;
}

/**
 * 聚合边过滤（确定性）：w < minWeight 滤除 → 按 weight 降序（同 weight 按端点字典序
 * 稳定排序）贪心保留，每簇参与边数 ≤ perClusterTop。T1 时代 38 簇边少全画无碍；
 * 换核后 40+ 中小簇互联边数暴涨（真库实测 883 条），trunk 概览只保留结构性的强边。
 */
export function filterTrunkLinks(
  links: readonly TrunkLink[],
  opts: TrunkLinkFilterOptions = {},
): TrunkLink[] {
  const minWeight = opts.minWeight ?? 2;
  const perClusterTop = opts.perClusterTop ?? 6;
  if (perClusterTop <= 0) return links.filter((l) => l.weight >= minWeight);
  const sorted = [...links]
    .filter((l) => l.weight >= minWeight)
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        (a.source < b.source ? -1 : a.source > b.source ? 1 : a.target < b.target ? -1 : 1),
    );
  const degree = new Map<string, number>();
  const kept: TrunkLink[] = [];
  for (const l of sorted) {
    const ds = degree.get(l.source) ?? 0;
    const dt = degree.get(l.target) ?? 0;
    if (ds >= perClusterTop || dt >= perClusterTop) continue; // 任一端满即拒：硬封顶
    degree.set(l.source, ds + 1);
    degree.set(l.target, dt + 1);
    kept.push(l);
  }
  return kept;
}

/** 聚合边透明度 ∝ weight 分级（配合过滤：留下的边也分强弱，弱边近隐不抢视觉） */
export function trunkEdgeAlpha(weight: number): number {
  if (weight >= 50) return 0.7;
  if (weight >= 10) return 0.45;
  return 0.22;
}

export type TrunkViewReason = 'ok' | 'off' | 'no-communities' | 'filters';

export interface TrunkViewInput {
  scope: GraphScope | null;
  scene: TrunkScene | null;
  globalView: 'trunk' | 'full';
  showOrphans: boolean;
  showDeadLinks: boolean;
  visibleTypes: string[];
  companion: boolean;
}

/**
 * 生效条件（设计 §4.2 verbatim）：graphScope==null && clusters 非空 && viewMode=trunk
 * && 筛选三开关默认态。reason 驱动 UI：no-communities → 开关不渲染；filters → 置灰
 * + 提示；off → 可用未选。优先级 no-communities > filters > off（用户先看到「为什么不能」）。
 * companion 副视图与局部 scope 永不 trunk（设计：它们本就只渲染邻域）。
 */
export function resolveTrunkView(input: TrunkViewInput): { active: boolean; reason: TrunkViewReason } {
  const filtersDefault =
    input.visibleTypes.length === 0 && input.showOrphans && input.showDeadLinks;
  if (input.scope !== null || input.companion || input.scene === null) {
    return { active: false, reason: 'no-communities' };
  }
  if (!filtersDefault) return { active: false, reason: 'filters' };
  if (input.globalView !== 'trunk') return { active: false, reason: 'off' };
  return { active: true, reason: 'ok' };
}

/** 簇团半径 ∝ √成员数（设计 §4.2）：4 + √size（引擎再乘 nodeScale） */
export function trunkBlobRadius(size: number): number {
  return 4 + Math.sqrt(size);
}

/** 环带宽度比例（进入式导航 round 6）：宽 = 簇半径 × 此比例，再夹上下限 */
export const RING_WIDTH_RATIO = 0.28;
/** 环带宽度下限（画布单位）：小簇保住「可进入容器」的可读环带 */
export const RING_WIDTH_MIN = 4;
/** 环带宽度上限（画布单位）：巨簇环带不随盘面无限变粗（真机 round 6 拍板：需要取值范围） */
export const RING_WIDTH_MAX = 8;
/** 环带内缘与簇盘面之间的固定间隙（画布单位） */
export const RING_GAP = 1.5;

/** 簇环带宽度：随簇半径成比例、夹 [RING_WIDTH_MIN, RING_WIDTH_MAX]。旧配方是固定绝对宽
 *  （r+3..r+10 恒 7）——小簇上环带占比过重（光环喧宾夺主）、巨簇上占比过薄；比例式让
 *  「在场 = 可进入的容器」的环带语言在任意簇尺寸下读感一致（连续/分段两形态共用）。 */
export function trunkRingWidth(r: number): number {
  return Math.min(Math.max(r * RING_WIDTH_RATIO, RING_WIDTH_MIN), RING_WIDTH_MAX);
}

/** 聚合边粗细 ∝ log(簇间边数)：1 + log2(weight)，weight<1 钳到 1（引擎再乘 edgeWidth） */
export function trunkEdgeWidth(weight: number): number {
  return 1 + Math.log2(Math.max(weight, 1));
}

/** 簇色 = 簇 id charCode 累加 hash 进 NODE_TYPE_COLORS 去重调色板（确定性；同色邻居 v1 接受，设计 §六） */
export function trunkClusterColor(id: string): string {
  const palette = [...new Set(Object.values(NODE_TYPE_COLORS))];
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash + id.charCodeAt(i)) % 997;
  return palette[hash % palette.length]!;
}

/**
 * trunk 态出图卡片的统计行：描述**画面上的 trunk 对象**（簇/枢纽数），不是全库计数——
 * 截图是 trunk 画布（几个团），统计写「511 篇」就是卡片对图面撒谎（GraphPage 出图红线：
 * 「图里 300 个点、标题写 1284 篇——比不写更糟」；终审 Important-3）。
 * label 由调用方传 i18n 文案。
 */
export function trunkExportMeta(scene: TrunkScene, clusterLabel: string, hubLabel: string): string {
  const parts: string[] = [];
  // 只数当前场景顶层簇（进入式导航 T3：深层场景的 trunkSceneRef 就是派生场景，天然即顶层）
  if (scene.clusters.length > 0) parts.push(`${clusterLabel} ${scene.clusters.length}`);
  if (scene.hubs.length > 0) parts.push(`${hubLabel} ${scene.hubs.length}`);
  return parts.join(' · ');
}

// ─── 进入式导航（2026-12-03-graph-enter-navigation 定稿：点圆=进入单焦点模型的纯函数层，T2/T3 消费）───

/** 导航栈条目：root = 全库 trunk 总览；cluster = 正在看 clusterId 的 L1 子簇场景；
 *  members = 正在看 clusterId 的成员层子图。cluster/members 携带进入那一刻的簇成员（刷新保态校验用）。 */
export type TrunkNavEntry =
  | { kind: 'root' }
  | { kind: 'cluster'; clusterId: string; memberIds: string[] }
  | { kind: 'members'; clusterId: string; memberIds: string[] };

/**
 * L1 子簇场景（进入复合簇后的画面）：有 children → { hubs: [], clusters: children,
 * links: 子簇聚合边, crumbCount: 0, quality: 'ok' }；无 children → null（叶子簇走成员层）。
 * 聚合边：graph.edges 两端各自落进不同 child 的 memberIds 才计（端点不在任何 child → 丢弃），
 * pair 权重 = 边数（方向无关，端点按 id 字典序归一）；产出过
 * filterTrunkLinks({ minWeight: 1, perClusterTop: 6 })，再按 (source, target) 字典序排序（确定性）。
 */
export function childSceneOf(cluster: TrunkCluster, graph: GraphData): TrunkScene | null {
  const children = cluster.children;
  if (!children || children.length === 0) return null;

  const childOfMember = new Map<string, string>();
  for (const ch of children) {
    for (const m of ch.memberIds) childOfMember.set(m, ch.id);
  }
  const pairWeight = new Map<string, number>();
  for (const e of graph.edges) {
    const s = childOfMember.get(e.source);
    const t = childOfMember.get(e.target);
    if (!s || !t || s === t) continue;
    const [a, b] = s < t ? [s, t] : [t, s];
    const key = `${a}\u0000${b}`;
    pairWeight.set(key, (pairWeight.get(key) ?? 0) + 1);
  }
  const links = filterTrunkLinks(
    [...pairWeight.entries()].map(([key, weight]) => {
      const i = key.indexOf('\u0000');
      return { source: key.slice(0, i), target: key.slice(i + 1), weight };
    }),
    { minWeight: 1, perClusterTop: 6 },
  ).sort(
    (x, y) =>
      x.source < y.source
        ? -1
        : x.source > y.source
          ? 1
          : x.target < y.target
            ? -1
            : x.target > y.target
              ? 1
              : 0,
  );

  return { hubs: [], clusters: [...children], links, crumbCount: 0, quality: 'ok' };
}

/**
 * 成员层子图（进入叶子簇后的画面）：nodes = graph.nodes 中 key ∈ memberIds
 * （含死链/孤立，**不过滤**——trunk 生效时筛选开关恒默认态，簇成员是合法展示对象）；
 * edges = 两端都在场的边。memberIds 顺序无关，输出顺序 = graph 原顺序。
 */
export function memberSubgraphOf(
  cluster: TrunkCluster,
  graph: GraphData,
): { nodes: GraphNode[]; edges: GraphData['edges'] } {
  const members = new Set(cluster.memberIds);
  return {
    nodes: graph.nodes.filter((n) => members.has(n.key)),
    edges: graph.edges.filter((e) => members.has(e.source) && members.has(e.target)),
  };
}

/** 分段环默认段数：sizes 再多也只画前 6 段（降序取大） */
export const SEGMENT_RING_MAX_SEGMENTS = 6;
/** 分段环默认段缝：4°（定稿 §二规则 4） */
export const SEGMENT_RING_GAP_RAD = Math.PI / 45;

/**
 * 分段环几何（复合簇标识，定稿 §二规则 4）：sizes 取降序前 maxSegments(默认 6) 段，
 * 段长 ∝ size、段间 gapRad(默认 4°) 缝、起始 -π/2（12 点钟）顺时针铺满 2π。
 * 每段尾随一条缝（含末段环绕缝），弧净占 = 2π − 段数×gap，末段 end = -π/2 + 2π − gap。
 * sizes 空 → []。确定性：同输入两次调用逐字段相等。
 */
export function segmentRingAngles(
  sizes: number[],
  opts?: { maxSegments?: number; gapRad?: number },
): Array<{ start: number; end: number }> {
  const maxSegments = opts?.maxSegments ?? SEGMENT_RING_MAX_SEGMENTS;
  const gapRad = opts?.gapRad ?? SEGMENT_RING_GAP_RAD;
  const sorted = [...sizes].sort((a, b) => b - a).slice(0, maxSegments);
  const n = sorted.length;
  if (n === 0) return [];
  const total = sorted.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return []; // 防御：全零尺寸无弧可分（正常 payload size ≥ 1）
  const arcTotal = 2 * Math.PI - n * gapRad;
  const out: Array<{ start: number; end: number }> = [];
  let cursor = -Math.PI / 2;
  for (const size of sorted) {
    const len = (arcTotal * size) / total;
    out.push({ start: cursor, end: cursor + len });
    cursor += len + gapRad;
  }
  return out;
}

/**
 * 刷新保态（进入式导航）：graph 刷新换新 trunkScene 后，对 stack 非 root 条目
 * 自顶向下逐层校验——按 id 在 nextRoot 深查找（findClusterDeep），消失 → 在该层截断；
 * memberIds 与新簇重合度（交集/旧集合大小）< minOverlap(默认 0.8) → 在该层截断。
 * 返回校验后的栈（至少含 root；输入保证 stack[0] 是 root）。无深度上限。
 */
export function revalidateNavStack(
  stack: TrunkNavEntry[],
  nextRoot: TrunkScene,
  minOverlap = 0.8,
): TrunkNavEntry[] {
  const out: TrunkNavEntry[] = [stack[0] ?? { kind: 'root' }];
  for (let i = 1; i < stack.length; i++) {
    const entry = stack[i]!;
    if (entry.kind === 'root') {
      out.push(entry); // 防御：约定栈中仅 stack[0] 为 root，异常形态透传不校验
      continue;
    }
    const cluster = findClusterDeep(nextRoot.clusters, entry.clusterId);
    if (!cluster) break;
    const old = new Set(entry.memberIds);
    let hit = 0;
    for (const m of cluster.memberIds) {
      if (old.has(m)) hit++;
    }
    const overlap = old.size === 0 ? 1 : hit / old.size;
    if (overlap < minOverlap) break;
    out.push(entry);
  }
  return out;
}
