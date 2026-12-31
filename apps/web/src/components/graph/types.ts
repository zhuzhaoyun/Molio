// apps/web/src/components/graph/types.ts

/**
 * 力参数语义（v6，Obsidian 式有机布局，无 radial 力；引擎内置 forceX/Y 约束与放大 collide）：
 * - centerStrength: forceCenter().strength()，整体居中（平移）
 * - repelStrength:  forceManyBody().strength()，负值排斥（Obsidian repel 10 的 d3 近似 ≈ -30）
 * - linkStrength:   forceLink().strength()，0 = 自动（d3 默认按度数加权，hub 连线自动变软）
 * - linkDistance:   forceLink().distance()，连线静息长度（Obsidian 默认 250）
 *
 * v1 Sigma + 逐节点弹簧；v2 自研 Quartz 式；v3 对齐 Quartz 默认；v4 移除 radial 力；
 * v5 对齐 Obsidian graph.json 实测默认（repel -30 / distance 250 / 节点半径 2x）。
 * 版本升级时旧 forces 值会被重置（见 useGraphSettings.migrateSettings）。
 */
export interface ForceParams {
  centerStrength: number;   // forceCenter strength, default 0.3
  repelStrength: number;    // forceManyBody strength, default -80
  linkStrength: number;     // forceLink strength, 0 = auto, default 0
  linkDistance: number;     // forceLink distance, default 50
}

export type ThemeMode = 'light' | 'dark' | 'system';

export type ColorByMode = 'community' | 'type';
export type ClusterColorMode = 'uniform' | 'cluster';
export type GraphLayer = 'trunk' | 'members' | 'notes';

/** 少于这个数量的可见笔记使用未分组色，面板与导出也展示这一规则。 */
export const MIN_COMMUNITY_SIZE = 3;

/** 持久化结构版本号，语义变更时递增以触发迁移 */
export const SETTINGS_VERSION = 7;

export interface GraphSettings {
  version: number;          // 持久化结构版本（SETTINGS_VERSION）
  theme: ThemeMode;
  nodeScale: number;        // multiplier for nodeSize(), default 1.0
  edgeWidth: number;        // edge line width, default 0.8
  showOrphans: boolean;     // default true
  showDeadLinks: boolean;   // default true
  visibleTypes: string[];   // node types to show, empty = show all
  /** 全局视图模式（trunk 视图 T2）：'trunk'=枝干（默认），'full'=全量。全局生效（非按库），显式选择必须尊重并持久化 */
  globalView: 'trunk' | 'full';
  /** 全量图和局部图的笔记着色偏好。 */
  colorBy: ColorByMode;
  /** 枝干总览和子簇共用，独立于笔记着色。 */
  clusterColorBy: ClusterColorMode;
  forces: ForceParams;
}

/** 叶子簇已经确定了成员范围，进入或刷新时都不再划分社区。 */
export function graphColorMode(
  layer: GraphLayer,
  settings: Pick<GraphSettings, 'colorBy' | 'clusterColorBy'>,
): ColorByMode | ClusterColorMode {
  if (layer === 'trunk') return settings.clusterColorBy;
  return layer === 'members' ? 'type' : settings.colorBy;
}

export interface ThemeColors {
  bg: string;
  node: string;
  isolated: string;
  hover: string;
  selected: string;
  selectedBorder: string;
  edge: string;
  edgeHover: string;
  edgeSelected: string;
  label: string;
  deadNode: string;
  dimmed: string;
  /** 统一着色时的簇底色和环色。 */
  clusterFill: string;
  clusterRing: string;
  /** 按簇或按社区着色共用的调色板。 */
  communityPalette: string[];
}

// Obsidian 式有机布局配方 v6（在史记等密集库上由离线 harness 标定）：\r
//   密集图（平均度数 ~10）里仅靠 charge 无法撑开局部间距（spacingRatio 1.23，放大即叠团）。\r
//   v6 = 中等排斥(-120) + forceX/Y 谐波约束(0.06，引擎内置) 控制整体范围 +\r
//   collide 半径 = 绘制半径×5+4（引擎内置）撑开局部 → spacingRatio ~5，\r
//   远看均布、放大后节点彼此分离，与 Obsidian 缩放行为一致。\r
// 节点半径 = (2 + sqrt(度数)) * 2 * nodeScale，collide iterations 3。\r
/** 力参默认值。与 contracts 的 GRAPH_LAYOUT_RECIPE 逐项一致（H3 单一来源防漂移——
 * graph-layout-contracts.test.ts 钉住；用户可改，改后浏览器不再走低温精修档）。 */
export const DEFAULT_FORCE_PARAMS: ForceParams = {
  centerStrength: 0.2,
  repelStrength: -120,
  linkStrength: 0,   // 0 = d3 默认（按度数加权）
  linkDistance: 250,
};

export const DEFAULT_SETTINGS: GraphSettings = {
  version: SETTINGS_VERSION,
  theme: 'system',
  nodeScale: 1.0,
  edgeWidth: 0.8,
  showOrphans: true,
  showDeadLinks: true,
  visibleTypes: [],  // empty = all visible
  globalView: 'trunk',
  colorBy: 'type',
  clusterColorBy: 'uniform',
  forces: { ...DEFAULT_FORCE_PARAMS },
};

// 社区调色板：浅色底用深饱和色（白底小圆点加深一档才有对比度），
// 深色底用提亮版（同一色相族，主题切换观感一致）。
// 基于 Tableau/Vega 分类色板，避开选中紫（#8B5CF6）与孤立/死链灰。
const COMMUNITY_PALETTE_LIGHT = [
  '#3A5F8A', '#D9760E', '#468A3D', '#C93A3D', '#4E9994', '#D9A812',
  '#96608A', '#E97A87', '#845F4C', '#5FA39C', '#BC85AF', '#357A76',
];
const COMMUNITY_PALETTE_DARK = [
  '#6BA3D6', '#F5A623', '#7BC96F', '#FF6B6B', '#8FD6D1', '#F5D76E',
  '#C99AC0', '#FFB3BA', '#B08D76', '#A0DAD3', '#E5C3DA', '#6FBFB8',
];

/**
 * 出厂设置的全新副本（深到 visibleTypes / forces 一级）。
 *
 * 一定要新对象：默认值里的数组和对象若被直接引用出去，后续 updateSettings /
 * 拖滑块会把改动写回这两份常量，「恢复默认设置」就只干净一次。
 */
export function defaultSettings(): GraphSettings {
  return {
    ...DEFAULT_SETTINGS,
    visibleTypes: [...DEFAULT_SETTINGS.visibleTypes],
    forces: { ...DEFAULT_FORCE_PARAMS },
  };
}

export const LIGHT_THEME: ThemeColors = {
  bg: '#FAFAFA',
  node: '#5C5C5C',
  isolated: '#999999',
  hover: '#333333',
  selected: '#8B5CF6',
  selectedBorder: '#7C3AED',
  // Obsidian 淡边：~10% 不透明，让节点而非边成为视觉主体
  edge: 'rgba(0,0,0,0.10)',
  edgeHover: '#C4B5FD',
  edgeSelected: '#8B5CF6',
  label: '#6B6B6B',
  deadNode: '#D4D4D4',
  dimmed: 'rgba(0,0,0,0.04)',
  clusterFill: '#DFE6EA',
  clusterRing: '#5C6C7A',
  communityPalette: COMMUNITY_PALETTE_LIGHT,
};

export const DARK_THEME: ThemeColors = {
  bg: '#0F1117',
  node: '#9CA3AF',
  isolated: '#4A5360',
  hover: '#D1D5DB',
  selected: '#8B5CF6',
  selectedBorder: '#7C3AED',
  edge: 'rgba(255,255,255,0.24)',
  edgeHover: 'rgba(139,92,246,0.6)',
  edgeSelected: '#8B5CF6',
  label: '#9CA3AF',
  deadNode: '#4A5360',
  dimmed: '#1A1D2A',
  clusterFill: '#334252',
  clusterRing: '#A3B5C6',
  communityPalette: COMMUNITY_PALETTE_DARK,
};

/** Resolve theme mode to actual colors, following the app chrome theme first. */
export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') {
    // 优先跟随 app 的 data-theme（Obsidian 一致：深色 app → 深色画布），再回退 OS
    if (typeof document !== 'undefined') {
      const appTheme = document.documentElement.getAttribute('data-theme');
      if (appTheme === 'dark') return 'dark';
      if (appTheme === 'light') return 'light';
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }
  return mode;
}

export function getThemeColors(mode: ThemeMode): ThemeColors {
  return resolveTheme(mode) === 'dark' ? DARK_THEME : LIGHT_THEME;
}

/** 节点类型 → 语义大类（筛选面板按大类聚合，避免自由文本 type 漏出原始 key） */
export type NodeTypeGroup = 'document' | 'knowledge' | 'opinion' | 'other';

export const NODE_TYPE_GROUP_LABEL: Record<NodeTypeGroup, string> = {
  document: '文档 / 源文件',
  knowledge: '概念 / 实体',
  opinion: '对比 / 问答',
  other: '其他',
};

export const NODE_TYPE_GROUP_COLORS: Record<NodeTypeGroup, string> = {
  document: '#8899AA',
  knowledge: '#8B5CF6',
  opinion: '#D97706',
  other: '#808080',
};

const NODE_TYPE_GROUP_OF: Record<string, NodeTypeGroup> = {
  document: 'document',
  source: 'document',
  wiki: 'document',
  overview: 'document',
  session: 'document',
  project: 'document',
  concept: 'knowledge',
  entity: 'knowledge',
  tag: 'knowledge',
  agent: 'knowledge',
  comparison: 'opinion',
  question: 'opinion',
  workflow: 'opinion',
  aiModel: 'opinion',
};

/**
 * 节点类型颜色（由语义大类单一来源派生）：引擎渲染、筛选面板、面板图例、导出卡片图例共用，
 * 避免子类型色值（如 wiki）与所属大类组色产生漂移。
 */
export const NODE_TYPE_COLORS: Record<string, string> = Object.fromEntries(
  Object.entries(NODE_TYPE_GROUP_OF).map(([type, group]) => [type, NODE_TYPE_GROUP_COLORS[group]]),
);

/** 节点类型显示标签（由语义大类单一来源派生） */
export const NODE_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(NODE_TYPE_GROUP_OF).map(([type, group]) => [type, NODE_TYPE_GROUP_LABEL[group]]),
);

export function nodeTypeGroup(nodeType: string | null | undefined): NodeTypeGroup {
  return nodeType && Object.hasOwn(NODE_TYPE_GROUP_OF, nodeType) ? NODE_TYPE_GROUP_OF[nodeType] : 'other';
}

export const NODE_TYPE_GROUP_ORDER: NodeTypeGroup[] = ['document', 'knowledge', 'opinion', 'other'];
