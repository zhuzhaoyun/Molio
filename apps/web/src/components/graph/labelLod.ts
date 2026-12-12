/**
 * 统一标签 LOD 规则（H2，设计 docs/2026-11-18-graph-h2-expand-interaction-design.md §4.3）。
 *
 * 一条规则同时管常显与 hover（替代旧「焦点邻域全显 + LABEL_BUDGET 度数池」——hover 邻居
 * 无条件显名正是大库「文字干扰」的根）：
 *   1. 候选 = 视口内节点（中心落在 view rect 外扩 radius 的范围内）；
 *   2. eligible = forceShow（trunk blob，直径恒过阈是 T2 的「簇名常显」承诺）|| hovered（拍板 #2
 *      无条件显）|| 屏幕直径 2·radius·k ≥ minScreenDiameter（代拍 C：判屏幕 px 不绑绝对 zoom，
 *      换分辨率/窗口大小不用重调）；
 *   3. 排序 hovered > neighbour > forceShow > 度数降序（同级按 key 字典序稳定）；
 *   4. 截 maxOnScreen——同屏名字总数上限，防边界 zoom 档位上的新汤（neighbour 享优先不豁免）。
 *
 * 纯函数无 Pixi 依赖（node:test 直测，trunkScene.ts 同款纪律）；贪心碰撞检测仍在引擎
 * syncLabels 里做（greedyLabelLayout），本模块只产出「按优先级排序的可见 key 列表」。
 */

export interface LabelPriority {
  key: string;
  degree: number;
  /** trunk 簇团 blob：直径豁免（远景簇名不消失，T2 行为不变） */
  forceShow?: boolean;
}

interface LabelPoint {
  x?: number;
  y?: number;
  radius: number;
}

export interface LabelLodNode extends LabelPriority, LabelPoint {}

export interface LabelLodInput {
  nodes: LabelLodNode[];
  /** sim 坐标系视口（getSnapshot 的 view 口径：x/y 为左上角，w/h 为世界宽高） */
  view: { x: number; y: number; w: number; h: number };
  /** 当前缩放（屏幕直径 = 2·radius·k） */
  k: number;
  hoveredKey: string | null;
  neighbourKeys: ReadonlySet<string>;
  /** 屏幕直径阈值（px），默认 8（代拍 B，验收校准后钉死） */
  minScreenDiameter?: number;
  /** 同屏可见标签总数上限，默认 60（代拍 B） */
  maxOnScreen?: number;
}

/** 图结构变化才重排。视口、缩放、焦点都不改变同级节点的顺序。 */
export function rankLabels<T extends LabelPriority>(nodes: readonly T[]): T[] {
  return [...nodes].sort((a, b) =>
    b.degree - a.degree || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** 焦点变化时稳定分桶，hovered > neighbour > forceShow > 普通。 */
export function prioritizeLabels<T extends LabelPriority>(
  ranked: readonly T[],
  { hoveredKey, neighbourKeys }: Pick<LabelLodInput, 'hoveredKey' | 'neighbourKeys'>,
): T[] {
  const hovered: T[] = [], neighbours: T[] = [], forced: T[] = [], rest: T[] = [];
  for (const n of ranked) {
    if (n.key === hoveredKey) hovered.push(n);
    else if (neighbourKeys.has(n.key)) neighbours.push(n);
    else if (n.forceShow) forced.push(n);
    else rest.push(n);
  }
  return hovered.concat(neighbours, forced, rest);
}

/** 每帧读取实时坐标，按优先级找到足够的可见标签就停。 */
export function selectRankedLabels<T extends LabelPriority>(
  ordered: readonly T[],
  { view, k, hoveredKey, minScreenDiameter = 8, maxOnScreen = 60 }: Omit<LabelLodInput, 'nodes' | 'neighbourKeys'>,
  position: (node: T) => LabelPoint,
): T[] {
  const selected: T[] = [];
  for (const node of ordered) {
    if (selected.length >= maxOnScreen) break;
    const { x, y, radius } = position(node);
    if (x == null || y == null) continue;
    if (node.key !== hoveredKey && !node.forceShow && 2 * radius * k < minScreenDiameter) continue;
    if (x < view.x - radius || x > view.x + view.w + radius ||
        y < view.y - radius || y > view.y + view.h + radius) continue;
    selected.push(node);
  }
  return selected;
}

/** 一次性调用入口。引擎在图或焦点变化时分别复用前两个阶段的结果。 */
export function selectLabels(input: LabelLodInput): string[] {
  const ordered = prioritizeLabels(rankLabels(input.nodes), input);
  return selectRankedLabels(ordered, input, n => n).map(n => n.key);
}
