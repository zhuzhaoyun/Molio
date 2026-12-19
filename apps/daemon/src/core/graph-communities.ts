/**
 * 知识图谱社区发现（trunk 视图 T1）——确定性 Louvain + hub 保留 + trunk 聚合边。
 *
 * 纯函数：吃 buildGraph 的产物（GraphData），吐 contracts 的 GraphCommunities。
 * 在图 worker 内随 buildGraph 一起跑（Louvain O(E)·轮数，40k 边毫秒级——spike
 * 实测 20ms/6981 节点），随图一起进 VaultCache——communities 是派生数据，随图
 * 同生命周期（设计 docs/2026-11-15-graph-trunk-view-design.md §4.1；换核设计
 * docs/2026-11-27-graph-community-hierarchy-design.md）。
 *
 * **确定性是硬要求**（同图两次计算逐字段相等）：一切迭代都走排序后的数组；
 * Louvain 内核平票取社区最小原始 key（graph-louvain.ts）；簇按成员最小 key
 * 排序编号 c1..cn；聚合边端点按字典序规范化后排序；内核不使用随机。
 *
 * hub 口径（2026-11-18 校准修订，换核后保持）：hub 边不进社区发现——hub 是
 * 跨社区的桥而非社区成员，计入模块度会把全部社区冲成一个大簇；纯 hub 卫星
 * （只连 hub 的节点）因此无社区结构，计入碎屑。hub 本身照旧不进任何
 * memberIds（§4.1 评审 #7）。
 *
 * trunk 渲染预算：簇数 ≤ TRUNK_MAX_CLUSTERS，超出按尺寸保留前 N，其余整簇
 * 折进「其他」容器（带 children，2026-12-02——Louvain 形态下真簇小而多，落碎屑
 * 曾把真库 46% 成员扫进散点）；容器（含溢出落碎屑的）持有占比过大时
 * quality=degenerate 如实告知。设计 docs/2026-12-02-graph-other-fold-plan.md。
 *
 * 数据口径（§4.1 评审 #7）：死链幻影（deadLink）与孤立节点不进社区发现输入、
 * 不计入聚合边，只计入 crumbCount；簇 size/命名统计只数 memberIds。
 */

import type {
  GraphCluster,
  GraphCommunities,
  GraphCommunityLink,
  GraphData,
  GraphEdge,
  GraphNode,
} from '@molio/contracts';
import { louvainCommunities, type LouvainEdge } from './graph-louvain.js';

/** 小库不启用 trunk 的默认节点数门（MOLIO_GRAPH_TRUNK_MIN_NODES 可覆盖，≤0 = 强制启用） */
export const DEFAULT_TRUNK_MIN_NODES = 500;

/** hub 判定下限：度数 ≥ max(50, 5×P90(连通真实节点度数)) */
const HUB_MIN_DEGREE = 50;
const HUB_P90_MULT = 5;

export interface DetectCommunitiesOptions {
  /** 小库门，默认 DEFAULT_TRUNK_MIN_NODES */
  minNodes?: number;
  /** 默认 max(HUB_MIN_DEGREE, HUB_P90_MULT×P90(输入节点度数))；测试注入小值 */
  hubThreshold?: number;
  /** 默认 5；低于则整簇计入 crumbCount */
  clusterMinSize?: number;
  /** 递归分级门，默认 CLUSTER_RECURSE_CAP(300)；测试注入小值 */
  recurseCap?: number;
  /** 内部：递归分级深度（0=顶层）。递归自身用来守「深度 ≤2」，调用方勿设 */
  recursionDepth?: number;
  /** 一级真簇保留数，默认 TRUNK_MAX_CLUSTERS(40)；env MOLIO_GRAPH_TRUNK_MAX_CLUSTERS 可覆盖（测试注入小值） */
  maxClusters?: number;
  /** 每个「其他」容器最多装的超额簇数，默认 OTHER_CHUNK_CLUSTERS(30)；测试注入小值 */
  otherChunkClusters?: number;
  /** 「其他」容器个数上限，默认 OTHER_MAX_CONTAINERS(8)；测试注入小值 */
  otherMaxContainers?: number;
}

/** trunk 真簇数量上限：渲染对象 = 簇 + 其他容器 + hub，可读预算「几十」（设计 §4.2） */
export const TRUNK_MAX_CLUSTERS = 40;
/** 每个「其他」容器最多装的超额簇数：子域排布贴近已验证尺度（真库最大容器 21 子域） */
export const OTHER_CHUNK_CLUSTERS = 30;
/** 「其他」容器个数上限：一级屏面对象总数封顶在 40 + 8 + hub（病态碎片化库的溢出部分仍落碎屑） */
export const OTHER_MAX_CONTAINERS = 8;
/** 尘埃合并门：size < 此值的社区若与其他社区有边 → 并入边数最多的邻接社区（换核设计 §四） */
export const DUST_MERGE_MIN = 5;
/** 递归分级门：簇 size > 此值 → 诱导子图再切挂 children（深度 ≤2；换核设计 §四） */
export const CLUSTER_RECURSE_CAP = 300;
/** 「其他」容器（含溢出落碎屑）持有成员占非 hub 输入的比例超过此值 → quality degenerate（碎片化信号） */
const CAP_FOLD_DEGENERATE_SHARE = 0.2;

export function detectCommunities(graph: GraphData, opts: DetectCommunitiesOptions = {}): GraphCommunities {
  const minNodes = opts.minNodes ?? DEFAULT_TRUNK_MIN_NODES;
  const clusterMinSize = opts.clusterMinSize ?? 5;

  const nodeByKey = new Map<string, GraphNode>();
  for (const n of graph.nodes) nodeByKey.set(n.key, n);

  // 度数只统计两端都真实存在且都不是死链幻影的边（防御：边引用不存在的 key 时跳过）。
  // 幻影边若计入度数，断链堆积的废页会被推成 trunk hub（且其聚合边为空——屏上一个大点
  // 孤悬），幻影密集的库还会整体抬高 P90 阈值漏判真 hub——口径：幻影只进 crumbCount。
  const degree = new Map<string, number>();
  for (const e of graph.edges) {
    const s = nodeByKey.get(e.source);
    const t = nodeByKey.get(e.target);
    if (!s || !t || s.deadLink || t.deadLink) continue;
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }

  // crumbCount 基数：死链幻影 + 孤立真实节点（两者永不进簇/聚合边）
  let crumbCount = 0;
  for (const n of graph.nodes) {
    if (n.deadLink || (degree.get(n.key) ?? 0) === 0) crumbCount++;
  }

  if (graph.nodes.length < minNodes) {
    return { clusters: [], hubIds: [], links: [], crumbCount, quality: 'ok', otherHeldShare: 0 };
  }

  // 连通真实节点（hub 判定的取值域），按 key 升序（确定性的第一来源）
  const connected = graph.nodes
    .filter((n) => !n.deadLink && (degree.get(n.key) ?? 0) >= 1)
    .map((n) => n.key)
    .sort();

  // hub 判定（在 LPA 之前定身份）
  const hubThreshold =
    opts.hubThreshold ?? defaultHubThreshold(connected.map((k) => degree.get(k) ?? 0));
  const hubSet = new Set<string>();
  for (const k of connected) {
    if ((degree.get(k) ?? 0) >= hubThreshold) hubSet.add(k);
  }

  // 社区发现输入：真实、有边、非 hub 的节点。hub 边不进社区发现——hub 是跨社区
  // 的桥，计入模块度会把全部社区冲成一个大簇（校准实测：20 目录 → 1 团）；
  // 纯 hub 卫星因此在输入里零邻居 → 各自成组 → 走小簇碎屑路径。
  const input = connected.filter((k) => !hubSet.has(k));
  const indexOf = new Map<string, number>(input.map((k, i) => [k, i]));

  // 加权边（平行边累计权重——wikilink 重复引用天然加权，Louvain 模块度感知）
  const louvainEdges: LouvainEdge[] = [];
  for (const e of graph.edges) {
    const si = indexOf.get(e.source);
    const ti = indexOf.get(e.target);
    if (si === undefined || ti === undefined || si === ti) continue;
    louvainEdges.push({ source: e.source, target: e.target, weight: 1 });
  }

  // Louvain 划分（组内 key 升序、组间按最小 key 排序 → c1..cn 的编号基础）
  const groups = mergeDust(louvainCommunities(input, louvainEdges), louvainEdges);

  // 小簇整簇计碎屑（hub 已不在输入里，无需再剔除）
  const candidates: string[][] = [];
  for (const members of groups) {
    if (members.length < clusterMinSize) crumbCount += members.length;
    else candidates.push(members);
  }

  // 簇数量上限与「其他」容器（2026-12-02，docs/2026-12-02-graph-other-fold-plan.md）：
  // 按尺寸降序（Array.prototype.sort 稳定 → 同尺寸保持 min-key 序）保留前
  // maxClusters 个真簇；超额簇按 otherChunkClusters 分块折进「其他」容器（至多
  // otherMaxContainers 个——trunk 渲染对象（簇+容器+hub）停留在「几十」预算内，
  // 弱内聚库会碎片化出上百小簇，bench 实测 183），溢出预算的整簇仍落碎屑。
  // 容器以超额簇为 children，渲染/下钻/搜索全走 #443 嵌套机器，契约零变更。
  const maxClusters = opts.maxClusters ?? TRUNK_MAX_CLUSTERS;
  const otherChunk = opts.otherChunkClusters ?? OTHER_CHUNK_CLUSTERS;
  const otherMaxContainers = opts.otherMaxContainers ?? OTHER_MAX_CONTAINERS;
  candidates.sort((a, b) => b.length - a.length);
  const kept = candidates.slice(0, maxClusters);
  const excess = candidates.slice(maxClusters);
  const overflow = excess.slice(otherChunk * otherMaxContainers);
  for (const members of overflow) crumbCount += members.length;
  const containered = excess.slice(0, otherChunk * otherMaxContainers);
  const containerChunks: string[][][] = [];
  for (let i = 0; i < containered.length; i += otherChunk) {
    containerChunks.push(containered.slice(i, i + otherChunk));
  }

  // 一级簇统一按最小成员 key 编号（真簇与容器同序——确定性不变式不变）
  const drafts: { members: string[]; chunk: string[][] | null }[] = [
    ...kept.map((members) => ({ members, chunk: null as string[][] | null })),
    ...containerChunks.map((chunk) => ({ members: chunk.flat().sort(), chunk })),
  ];
  drafts.sort((a, b) => (a.members[0]! < b.members[0]! ? -1 : 1));

  const idOf = new Map<string, string>();
  const otherIds = new Set<string>();
  const clusters: GraphCluster[] = drafts.map((d, i) => {
    const id = `c${i + 1}`;
    for (const k of d.members) idOf.set(k, id);
    if (d.chunk) otherIds.add(id);
    return { id, label: '', memberIds: d.members, size: d.members.length };
  });

  // 容器 children：超额簇原样成为子域（id 在容器定号后补；标签规则同递归子域：
  // 「类别 · 代表篇」@ 目录 2 级，子层全集=容器成员，残余重名 ·size 兜底）
  for (let i = 0; i < clusters.length; i++) {
    const d = drafts[i]!;
    if (!d.chunk) continue;
    const c = clusters[i]!;
    const children: GraphCluster[] = d.chunk.map((members, j) => ({
      id: `${c.id}.${j + 1}`,
      label: '',
      memberIds: members,
      size: members.length,
    }));
    labelClusters(children, nodeByKey, d.members, graph.edges, 2, (ch) => `子域 #${children.indexOf(ch) + 1}`);
    disambiguateLabels(children);
    c.children = children;
  }

  // 聚合边：两端都属 trunk 对象（簇或 hub）且异对象；端点字典序规范化后聚合
  const resolveTrunk = (key: string): string | null => {
    if (hubSet.has(key)) return key;
    return idOf.get(key) ?? null;
  };
  const linkTally = new Map<string, number>();
  // 同一条内部边只归属一个递归子图，在已有的跨簇边统计中顺手分桶。
  const depth = opts.recursionDepth ?? 0;
  const recurseCap = opts.recurseCap ?? CLUSTER_RECURSE_CAP;
  const internal = new Map<string, GraphData['edges']>();
  if (depth < 2) {
    for (const c of clusters) {
      if (c.size > recurseCap && !otherIds.has(c.id)) internal.set(c.id, []);
    }
  }
  for (const e of graph.edges) {
    const s = resolveTrunk(e.source);
    const t = resolveTrunk(e.target);
    if (!s || !t) continue;
    if (s === t) {
      internal.get(s)?.push(e);
      continue;
    }
    // 分隔符用 NUL：trunk 端点（hub=库内相对路径）可含任意文件名字符（含 →），
    // '→' 做分隔符会把含该字符的端点切碎（T2 修，test 12）
    const SEP = '\u0000';
    const pairKey = s < t ? `${s}${SEP}${t}` : `${t}${SEP}${s}`;
    linkTally.set(pairKey, (linkTally.get(pairKey) ?? 0) + 1);
  }
  const links: GraphCommunityLink[] = [...linkTally.entries()]
    .map(([pair, weight]) => {
      const [source, target] = pair.split('\u0000');
      return { source: source!, target: target!, weight };
    })
    .sort((a, b) => (a.source === b.source ? (a.target < b.target ? -1 : 1) : a.source < b.source ? -1 : 1));

  // 簇命名「类别 · 代表篇」（设计 docs/2026-12-11-graph-cluster-naming-design.md §4.1）。
  // 目录前缀级数：顶层调用 1、递归子调用 2（孙代封顶 2，现行口径）；子层全集=父簇成员。
  // 容器跳过——其标签在下方强制赋「其他·成员数」（异质成员的文件夹众数会冒充真簇名）
  const folderDepth = Math.min(depth + 1, 2);
  labelClusters(
    clusters.filter((c) => !otherIds.has(c.id)),
    nodeByKey,
    graph.nodes.filter((n) => !n.deadLink).map((n) => n.key), // 全集=全部真实节点（含碎屑——容器②占比与通用标签分母的口径，与设计验证探针一致）
    graph.edges,
    folderDepth,
    (c) => `簇 #${clusters.indexOf(c) + 1}`,
  );
  const seenOther = new Map<string, number>();
  for (const c of clusters) {
    if (!otherIds.has(c.id)) continue;
    const n = (seenOther.get(String(c.size)) ?? 0) + 1;
    seenOther.set(String(c.size), n);
    c.label = n === 1 ? `其他·${c.size}` : `其他·${c.size}-${n}`;
  }
  disambiguateLabels(clusters); // 「·成员数」最后兜底（现行机制）

  // 递归分级（换核设计 §四）：size > recurseCap 的簇对其诱导子图递归
  // detectCommunities（**minNodes 覆盖为 0**——父级小库门会让 (CAP, minNodes)
  // 区间的递归空手而归，builder check 抓出的坑），结果挂 children；深度 ≤2；
  // 不可再分（<2 簇，含空）→ children 缺省。覆盖不变量：∪ children.memberIds ≡
  // parent.memberIds——子级 hub/碎屑/cap 折叠成员一律进「其他·N」兜底子域
  // （仅非空时存在），杜绝下钻后静默丢内容。children 不占 TRUNK_MAX_CLUSTERS
  // 预算（执行序：cap 折叠后才递归）。子图分辨率效应（m2 变小）是切分动力。
  if (depth < 2) {
    for (const c of clusters) {
      const subEdges = internal.get(c.id);
      if (!subEdges) continue; // 容器原有的折叠子域必须保留
      const subNodes: GraphNode[] = [];
      for (const k of c.memberIds) {
        const n = nodeByKey.get(k);
        if (n) subNodes.push(n);
      }
      const sub = detectCommunities(
        { nodes: subNodes, edges: subEdges, deadLinks: [] },
        { ...opts, minNodes: 0, recursionDepth: depth + 1 },
      );
      if (sub.clusters.length < 2) continue; // 不可再分（含空）→ children 缺省
      const assigned = new Set(sub.clusters.flatMap((x) => x.memberIds));
      const rest = c.memberIds.filter((k) => !assigned.has(k)).sort();
      // id 整树重写（子调用的 c1/c2 命名空间映射到父域 c3.1/c3.2…，孙代 c3.1.1…）
      const remapTree = (cl: GraphCluster, id: string): GraphCluster => ({
        id,
        label: cl.label,
        memberIds: cl.memberIds,
        size: cl.size,
        ...(cl.children ? { children: cl.children.map((gc, i) => remapTree(gc, `${id}.${i + 1}`)) } : {}),
      });
      const children: GraphCluster[] = sub.clusters.map((sc, i) => remapTree(sc, `${c.id}.${i + 1}`));
      // 非「其他」子域按新规则重标（兄弟之间比唯一性；子层全集 = 父簇成员，
      // 子层通用判定随之以成员为全集）。子调用的「其他」容器强制标签原样保留
      // （终审 Important #1）：子图碎成 >maxClusters 块时子调用也会折容器——
      // 若走类别命名，异质成员的文件夹众数会冒充真簇名（Review Focus #4 在子层同样成立）
      labelClusters(
        children.filter((ch) => !ch.label.startsWith('其他·')),
        nodeByKey,
        c.memberIds,
        subEdges,
        2,
        (ch) => `子域 #${children.indexOf(ch) + 1}`,
      );
      if (rest.length > 0) {
        children.push({
          id: `${c.id}.${children.length + 1}`,
          label: `其他·${rest.length}`,
          memberIds: rest,
          size: rest.length,
        });
      }
      disambiguateLabels(children);
      c.children = children;
    }
  }

  // 退化：①最大簇吞掉 >50% 非 hub 输入节点（巨团）；②「其他」容器（含溢出落
  // 碎屑的）持有占比 > CAP_FOLD_DEGENERATE_SHARE（碎片化——社区信号稀薄，大量
  // 内容收在「其他」里，横幅文案「簇结构不明显」语义仍真）
  const nonHubTotal = input.length; // hub 已不在 LPA 输入里
  const maxClusterSize = clusters.reduce((m, c) => Math.max(m, c.size), 0);
  const otherHeldMembers =
    containered.reduce((s, m) => s + m.length, 0) + overflow.reduce((s, m) => s + m.length, 0);
  const degenerate =
    (nonHubTotal > 0 && maxClusterSize / nonHubTotal > 0.5) ||
    (nonHubTotal > 0 && otherHeldMembers / nonHubTotal > CAP_FOLD_DEGENERATE_SHARE);
  const quality: GraphCommunities['quality'] = degenerate ? 'degenerate' : 'ok';
  // 判据②的数值透传（web 端按库规模分治横幅：巨库不劝「看原图」，改纯告知百分比）
  const otherHeldShare = nonHubTotal > 0 ? otherHeldMembers / nonHubTotal : 0;

  return { clusters, hubIds: [...hubSet].sort(), links, crumbCount, quality, otherHeldShare };
}

/**
 * 尘埃合并（换核设计 §四）：size < DUST_MERGE_MIN 的社区若与其他社区有边 →
 * 并入累计边权最大的邻接社区，平票取「最小成员 key」小的目标；**迭代到不动点**
 * （dust→dust→大簇的链尾巴不漏）。无边尘埃原样返回（交由下游碎屑路径）。
 * 语义对齐 LPA 时代的级联吸收——防 Louvain 长尾把 crumbCount 从「孤立点」
 * 膨胀成「社区残骸」（spike 实测全图 ~1300 个 ≤2 组）。
 *
 * 输入已按各组最小 key 有序。已跳过的组要么够大，要么没有跨组边，合并别的组
 * 不会让它们重新可合并。只有刚并出来的小组需要立即再试，无需每轮重建全图索引。
 */
function mergeDust(groups: string[][], edges: ReadonlyArray<LouvainEdge>): string[][] {
  if (!groups.some(g => g.length < DUST_MERGE_MIN)) return groups;
  // key → (邻接 key → 累计权重)
  const neighborWeights = new Map<string, Map<string, number>>();
  const bump = (a: string, b: string, w: number) => {
    let m = neighborWeights.get(a);
    if (!m) {
      m = new Map<string, number>();
      neighborWeights.set(a, m);
    }
    m.set(b, (m.get(b) ?? 0) + w);
  };
  for (const e of edges) {
    bump(e.source, e.target, e.weight);
    bump(e.target, e.source, e.weight);
  }

  const partitions = groups.map(g => [...g]);
  const groupOf = new Map<string, number>();
  partitions.forEach((g, gi) => g.forEach(k => groupOf.set(k, gi)));
  for (let gi = 0; gi < partitions.length; gi++) {
    const g = partitions[gi]!;
    while (g.length > 0 && g.length < DUST_MERGE_MIN) {
      const tally = new Map<number, number>();
      for (const k of g) {
        for (const [nb, w] of neighborWeights.get(k) ?? []) {
          const tgi = groupOf.get(nb);
          if (tgi === undefined || tgi === gi) continue;
          tally.set(tgi, (tally.get(tgi) ?? 0) + w);
        }
      }
      // 最大累计权重；平票显式取「目标组最小成员 key」小者（Map 插入序不可依赖）
      let best = -1;
      let bestW = 0;
      let bestKey = '';
      for (const [tgi, w] of tally) {
        const tKey = partitions[tgi]![0]!;
        if (w > bestW || (w === bestW && best >= 0 && tKey < bestKey)) {
          bestW = w;
          best = tgi;
          bestKey = tKey;
        }
      }
      if (best < 0) break;
      const target = partitions[best]!;
      // 两个小组仍不足门槛时，目标一定在后面。保留当前最小 key，接着处理。
      if (target.length + g.length < DUST_MERGE_MIN) {
        for (const key of target) groupOf.set(key, gi);
        g.push(...target);
        target.length = 0;
        continue;
      }
      // 大组只维护首位最小 key，避免每接收一小组就把整组重新排序。
      for (const key of g) groupOf.set(key, best);
      const offset = target.length;
      target.push(...g);
      if (target[offset]! < target[0]!) [target[0], target[offset]] = [target[offset]!, target[0]!];
      g.length = 0;
    }
  }
  return partitions.filter(g => g.length).map(g => g.sort()).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
}

/** 默认 hub 阈值：max(50, 5×P90(度数))；P90 线性插值。空输入 → 阈值 50。 */
function defaultHubThreshold(degrees: number[]): number {
  if (degrees.length === 0) return HUB_MIN_DEGREE;
  const sorted = [...degrees].sort((a, b) => a - b);
  const pos = 0.9 * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const p90 = lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return Math.max(HUB_MIN_DEGREE, HUB_P90_MULT * p90);
}

/**
 * 唯一众数（剔除集版）：出现最多的值唯一且不在剔除集 → 该值；并列/空 → null。
 * 「并列即无」沿用现行口径——簇确实横跨两类时不硬选。
 */
function uniqueMajorityEx(values: readonly string[], excluded?: ReadonlySet<string>): string | null {
  const tally = new Map<string, number>();
  for (const v of values) {
    if (!v || excluded?.has(v)) continue;
    tally.set(v, (tally.get(v) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  let ties = 0;
  for (const [v, c] of tally) {
    if (c > bestCount) {
      best = v;
      bestCount = c;
      ties = 1;
    } else if (c === bestCount) {
      ties++;
    }
  }
  return ties === 1 ? best : null;
}

// ── 簇命名「类别 · 代表篇」（设计 docs/2026-12-11-graph-cluster-naming-design.md §4.1）───

/** 两段名分隔符（带空格），与消歧后缀「·成员数」（无空格）视觉可分 */
const LABEL_SEP = ' · ';
/** 通用标签/容器目录的「超过一半」门槛（同一比例，§六.1） */
const GENERIC_SHARE = 0.5;
/** 约定结构目录：装的是「库级容器」不是主题，不成名。= wiki 构建约定 §2 的类型目录
 *  （含 meta）+ 三个顶层容器（wiki；raw=只读原始资料；docling_output=受保护目录，
 *  与 core/knowledge.ts PROTECTED_DIRS 同清单）。 */
const STRUCTURAL_DIRS: ReadonlySet<string> = new Set([
  'wiki',
  'raw',
  'docling_output',
  'wiki/sources',
  'wiki/entities',
  'wiki/concepts',
  'wiki/comparisons',
  'wiki/questions',
  'wiki/meta',
]);

/** 页面类型仅作兜底。总览必须有其他成员的标签佐证，避免 README、巡检报告等抢名。 */
const PAGE_KINDS = new Set(['人物', '事件', '地点', '政权', '实体', '概念', '概述', '总览']);

function clusterTopic(members: GraphNode[], genericTags: ReadonlySet<string>): string | null {
  const tags = members.flatMap(n => [...new Set(n.tags)]);
  const category = uniqueMajorityEx(tags, genericTags);
  // 即使「人物」等在全库过半而被过滤，也要能识别类型占主导的簇。
  const dominant = uniqueMajorityEx(tags);
  if (category && !PAGE_KINDS.has(category) && !PAGE_KINDS.has(dominant ?? '')) return category;

  const overviews = new Set(members.filter(n => n.nodeType === 'overview')
    .map(n => n.label.replace(/(?:概述|总览|概览)$/, '').trim()).filter(Boolean));
  if (overviews.size === 1) {
    const [topic] = overviews;
    if (topic && !genericTags.has(topic) && !PAGE_KINDS.has(topic)) {
      const supporting = members.filter(n => n.nodeType !== 'overview' && n.tags?.includes(topic)).length;
      // 至少两篇独立佐证，连同总览覆盖至少一成成员。
      if (supporting >= 2 && (supporting + 1) * 10 >= members.length) return topic;
    }
  }
  // 多篇不同总览不强选其一。具体标签至少要在两篇笔记中出现。
  const topic = uniqueMajorityEx(tags.filter(t => !PAGE_KINDS.has(t)), genericTags);
  return topic && tags.indexOf(topic) !== tags.lastIndexOf(topic) ? topic : category;
}

interface LabelDraft {
  c: GraphCluster;
  dirC: string | null;
  category: string | null;
  keepDir: boolean;
  /** 类别段（两段名的前半；仅代表篇/兜底时 ''） */
  catPrefix: string;
  repKey: string | null;
  label: string;
}

/** 给同一级的真簇定标签（targets 原地写 label）。设计 §4.1：
 *  目录众数在同级唯一 → 目录名；否则按总览和标签判断主题（剔除通用标签）→
 *  类别唯一仅类别、重名「类别 · 代表篇」；无类别 → 代表篇；都没有 → fallbackOf。
 *  残余重名（同名组）：代表篇改「目录/文件名」——从各代表篇路径的共同上级目录往下，
 *  取到刚好能把这组区分开的那一级（V1.4/four-gate-system）；仍重名交由 ·成员数 兜底。
 *
 *  - universe：本调用图的节点全集（顶层=全部真实节点；子域调用=父簇成员）——通用
 *    标签与容器目录②都按它算，子层以簇成员为全集（父级通用标签在子层自然剔除）。
 *  - folderDepth：目录前缀级数（一级 1 / 子域 2，现行口径）。
 *  - 确定性：一切遍历按 targets 传入序（调用方保证 id 升序）；代表篇平票取最小 key；
 *    残余组按首个成员在 targets 中的位置排序后定候选。
 */
function labelClusters(
  targets: readonly GraphCluster[],
  nodeByKey: ReadonlyMap<string, GraphNode>,
  universe: readonly string[],
  edges: ReadonlyArray<GraphEdge>,
  folderDepth: number,
  fallbackOf: (c: GraphCluster) => string,
): void {
  if (targets.length === 0) return;
  // 通用标签：出现在 >一半「带标签页面」上（universe 内）→ 库名级，不成类别
  const tagTally = new Map<string, number>();
  let taggedCount = 0;
  for (const k of universe) {
    const tags = nodeByKey.get(k)?.tags;
    if (!tags?.length) continue;
    taggedCount++;
    for (const t of new Set(tags)) tagTally.set(t, (tagTally.get(t) ?? 0) + 1);
  }
  const genericTags = new Set(
    [...tagTally].filter(([, n]) => n / taggedCount > GENERIC_SHARE).map(([t]) => t),
  );
  // 容器目录：固定清单 ∪ 容纳 >一半全集节点的目录前缀
  const containers = new Set(STRUCTURAL_DIRS);
  const dirTallyU = new Map<string, number>();
  let universeCount = 0;
  for (const k of universe) {
    const n = nodeByKey.get(k);
    if (!n) continue;
    universeCount++;
    const d = prefixFolder(n.path, folderDepth);
    if (d) dirTallyU.set(d, (dirTallyU.get(d) ?? 0) + 1);
  }
  for (const [d, n] of dirTallyU) {
    if (universeCount > 0 && n / universeCount > GENERIC_SHARE) containers.add(d);
  }
  // 全集内邻接（两端都在全集内的边）：簇内度数 = 邻居 ∩ 簇成员
  const universeSet = new Set(universe);
  const adjacency = new Map<string, Set<string>>();
  for (const k of universe) adjacency.set(k, new Set());
  for (const e of edges) {
    if (e.source === e.target) continue;
    if (!universeSet.has(e.source) || !universeSet.has(e.target)) continue;
    adjacency.get(e.source)?.add(e.target);
    adjacency.get(e.target)?.add(e.source);
  }

  const drafts: LabelDraft[] = targets.map((c) => ({
    c,
    dirC: null,
    category: null,
    keepDir: false,
    catPrefix: '',
    repKey: null,
    label: '',
  }));
  const dirCounts = new Map<string, number>();
  for (const d of drafts) {
    d.dirC = uniqueMajorityEx(
      d.c.memberIds.map((k) => prefixFolder(nodeByKey.get(k)?.path ?? k, folderDepth)),
      containers,
    );
    if (d.dirC) dirCounts.set(d.dirC, (dirCounts.get(d.dirC) ?? 0) + 1);
  }
  // 先决定实际采用的类别，再跨目录、标签统计重名。唯一目录保留原名，
  // 该簇未使用的标签也不应迫使其他簇追加代表篇。
  const categoryCounts = new Map<string, number>();
  for (const d of drafts) {
    d.keepDir = d.dirC !== null && dirCounts.get(d.dirC) === 1;
    d.category = d.keepDir ? d.dirC : clusterTopic(
      d.c.memberIds.map(k => nodeByKey.get(k)).filter((n): n is GraphNode => !!n),
      genericTags,
    ) ?? d.dirC;
    if (d.category) categoryCounts.set(d.category, (categoryCounts.get(d.category) ?? 0) + 1);
  }
  // 代表篇：簇内度数最高（跳过教材/总览/热缓存页，全跳过则不过滤；平票取最小 key）
  for (const d of drafts) {
    const memberSet = new Set(d.c.memberIds);
    const deg = new Map<string, number>();
    for (const k of d.c.memberIds) {
      let n = 0;
      for (const nb of adjacency.get(k) ?? []) if (memberSet.has(nb)) n++;
      deg.set(k, n);
    }
    const ranked = [...d.c.memberIds].sort((a, b) => (deg.get(b)! - deg.get(a)!) || (a < b ? -1 : 1));
    d.repKey = ranked.find((k) => {
      const n = nodeByKey.get(k);
      if (!n) return false;
      if (n.nodeType === 'source' || n.nodeType === 'overview') return false;
      if (n.label.toLowerCase() === 'hot') return false; // hot.md：约定 §5 热缓存页
      return true;
    }) ?? ranked[0] ?? null;
  }
  // 组名（§4.1 表）
  for (const d of drafts) {
    const repLabel = d.repKey ? nodeByKey.get(d.repKey)?.label ?? null : null;
    if (d.category && (d.keepDir || categoryCounts.get(d.category) === 1 || !repLabel)) {
      d.label = d.category;
    } else if (repLabel) {
      d.catPrefix = d.category ? d.category + LABEL_SEP : '';
      d.label = d.catPrefix + repLabel;
    } else {
      d.label = fallbackOf(d.c);
    }
  }
  // 残余重名：同名组的代表篇带目录（从共同上级往下取刚好区分的一级）
  const groups = new Map<string, LabelDraft[]>();
  for (const d of drafts) {
    const g = groups.get(d.label);
    if (g) g.push(d);
    else groups.set(d.label, [d]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const segsList = g.map((d) => (d.repKey ? nodeByKey.get(d.repKey)?.path.split('/').slice(0, -1) ?? [] : []));
    let common = 0;
    while (segsList.every((s) => s[common] !== undefined && s[common] === segsList[0]![common])) common++;
    const maxLen = Math.max(...segsList.map((s) => s.length));
    for (let len = common + 1; len <= maxLen; len++) {
      const cands = g.map((d, i) => {
        if (d.keepDir) return d.label;
        const rep = d.repKey ? nodeByKey.get(d.repKey)?.label ?? '' : '';
        return d.catPrefix + [...segsList[i]!.slice(common, len), rep].join('/');
      });
      if (new Set(cands).size === g.length) {
        g.forEach((d, i) => {
          d.label = cands[i]!;
        });
        break;
      }
    }
    // 根目录同名文件没有目录可补，不能让最后的 ·size 兜底连带改掉唯一目录。
    const fixed = g.find(d => d.keepDir);
    if (fixed) {
      for (const d of g) {
        if (d !== fixed && d.label === fixed.label) d.label += `·${d.c.size}`;
      }
    }
  }
  for (const d of drafts) d.c.label = d.label;
}

/** 同级标签的「·成员数」最后兜底（现行机制原样保留） */
function disambiguateLabels(clusters: readonly GraphCluster[]): void {
  const counts = new Map<string, number>();
  for (const c of clusters) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
  for (const c of clusters) {
    if ((counts.get(c.label) ?? 0) > 1) c.label = `${c.label}·${c.size}`;
  }
}

/** path 的前 depth 级目录；可用的目录级数不足时取全部目录级，无目录 → '' */
function prefixFolder(path: string, depth: number): string {
  const segs = path.split('/');
  const n = Math.min(depth, segs.length - 1);
  return n <= 0 ? '' : segs.slice(0, n).join('/');
}
