/**
 * PixiGraphEngine — force-directed knowledge graph renderer.
 *
 * 基于 Quartz v4 的 graph.inline.ts（MIT License, jackyzha0/quartz）：
 *   - 小图用 d3-force 和 Pixi Graphics，大图用社区布局、共享精灵和索引网格
 *   - 标签 Text 用 resolution: devicePixelRatio * 4 —— 高分辨率栅格化，缩放不糊
 *   - d3-zoom（缩放/平移/触控 pinch）+ d3-drag（节点拖拽，<500ms 判为点击）
 *   - @tweenjs/tween.js 做 hover/焦点 alpha 平滑过渡
 *   - 手动 rAF 渲染循环（app autoStart:false），节点坐标 + 画布中心偏移
 *   - 力模型 v6：charge(repelStrength) + center(centerStrength) + forceX/Y 谐波约束 +
 *     link(distance/strength) + collide(绘制半径×5+4, iterations 3)。
 *     collide 半径远大于绘制半径 → 远看均布、放大后节点彼此分离（Obsidian 同款空气感）
 *
 * 为 Molio 适配：
 *   - setData(统一节点/边) 之外保留 Minimap getSnapshot/subscribeRender、
 *     搜索 focusNode、设置面板 setForces/setStyle 等公共 API
 *   - hover 高亮节点与连线（焦点模式，hover 优先于搜索选中）；单击节点跳转文档；
 *     点击空白清除搜索选中；双击空白 fit
 *   - trunk 模式（T2，设计 §4.2）：setTrunkData 把 hub+簇团+聚合边表示成常规
 *     引擎节点/边——zoom/fit/snapshot/minimap/hover/脏标记协议全复用；簇团只是
 *     「带 trunkCluster 标记的节点」（blob 半径/簇色/常显标签），聚合边是「带
 *     trunkWeight 的边」（宽 ∝ log weight）。仿真用固定配方 TRUNK_FORCE（用户
 *     forces 只作用全量图），几十对象同步 settle 后立即 fit——不跑收敛三段式。
 */
import { Application, Container, Graphics, Text, Circle, Rectangle, Sprite, Texture, type ContainerChild } from 'pixi.js';
import { LARGE_GRAPH_NODES } from '@molio/contracts';
import { LocalSprings, placeLargeGraph } from './largeLayout';
import { EdgeBatch } from './edgeBatch';
import { LayoutStore, layoutFingerprint } from './layoutStore';
import { computeExportRect, resolveExportScale, viewportWorldRect, type Bounds } from './exportImage';
import {
  forceSimulation,
  forceManyBody,
  forceCenter,
  forceX,
  forceY,
  forceLink,
  forceCollide,
  type Simulation,
  type SimulationNodeDatum,
  type SimulationLinkDatum,
  type ForceLink,
  type ForceManyBody,
  type ForceCenter,
  type ForceCollide,
} from 'd3-force';
import { select } from 'd3-selection';
import { drag, type D3DragEvent } from 'd3-drag';
import { zoom, zoomIdentity, type ZoomBehavior, type ZoomTransform } from 'd3-zoom';
import { Group, Tween } from '@tweenjs/tween.js';
import {
  DEFAULT_SETTINGS, MIN_COMMUNITY_SIZE, NODE_TYPE_GROUP_COLORS, graphColorMode, nodeTypeGroup,
  type ColorByMode, type ClusterColorMode, type GraphLayer, type ForceParams, type ThemeColors,
} from '../types';
import { GRAPH_LAYOUT_RECIPE, autoLinkStrength } from '@molio/contracts';
import { planSeedRefine } from '../seedPolicy';
import {
  trunkBlobRadius,
  trunkEdgeWidth,
  trunkEdgeAlpha,
  findClusterDeep,
  topIdOf,
  segmentRingAngles,
  trunkRingWidth,
  RING_GAP,
  truncateTrunkLabel,
  type TrunkScene,
} from '../trunkScene';
import {
  clamp,
  easeCubicOut,
  dedupeEdges,
  computeFitTransform,
  greedyLabelLayout,
  SUPER_HUB_DEGREE,
  collideRadiusValue,
  louvainCommunities,
  assignCommunityColors,
} from './graphUtils';
import { prioritizeLabels, rankLabels, selectRankedLabels, type LabelPriority } from '../labelLod';

// ── Public types ──

export interface EngineNode {
  key: string;
  label: string;
  path: string;
  linkCount: number;
  nodeType?: string | null;
  /** Dead link placeholder node（未解析的 wikilink） */
  dead?: boolean;
  /** trunk 模式：本节点是簇团（blob 渲染：半径 ∝ √size、簇色、标签常显） */
  trunkCluster?: { size: number };
}

export interface EngineEdge {
  source: string;
  target: string;
  /** trunk 聚合边的真实边数：宽 ∝ log（进入式导航 T3：展开 spoke 机器已删，聚合边语义不变） */
  trunkWeight?: number;
}

export interface EngineCallbacks {
  /** 单击节点（非拖拽）—— Molio 用于跳转文档 */
  onNodeClick?: (key: string, node: EngineNode) => void;
  onNodeDoubleClick?: (key: string, node: EngineNode) => void;
  onHoverChange?: (key: string | null) => void;
  /** trunk 模式：单击簇团（进入式导航 T3：宿主 enterCluster 进入该簇的场景/成员层） */
  onTrunkClusterClick?: (clusterId: string) => void;
  onZoomOutLayer?: () => void;
  /** trunk blob hover（仅簇团节点触发）：屏幕坐标为 canvas 内 CSS px，r 为世界半径。
   *  null = 离开（立即回调，不等 150ms hover 迟滞）。 */
  onClusterHover?: (payload: { clusterId: string; sx: number; sy: number; r: number } | null) => void;
}

export interface EngineOptions {
  theme: ThemeColors;
  forces: ForceParams;
  nodeScale: number;
  edgeWidth: number;
}

export interface GraphSnapshot {
  /** key 让 e2e 能按节点身份比对坐标（Minimap 只用 x/y） */
  nodes: Array<{ key: string; x: number; y: number }>;
  /** 当前视口（simulation 坐标） */
  view: { x: number; y: number; w: number; h: number };
}

// ── Simulation / render types ──

interface SimNode extends SimulationNodeDatum {
  id: string;
  text: string;
  path: string;
  linkCount: number;
  nodeType?: string | null;
  dead?: boolean;
  /** trunk 模式：簇团标记（blob 渲染） */
  trunkCluster?: { size: number };
  /** 社区编号（0 = 最大社区），-1 或 undefined 表示未分组。 */
  community?: number;
  radius: number;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  source: SimNode;
  target: SimNode;
  /** trunk 模式：聚合边真实权重（宽度 ∝ log2）；全量边恒 undefined */
  trunkWeight?: number;
}

interface NodeRenderData extends LabelPriority {
  simulationData: SimNode;
  gfx: Graphics | Sprite;
  label?: Text;
  /** 标签逻辑尺寸（与 resolution 无关），标签碰撞检测用（创建时测量一次） */
  labelW: number;
  labelH: number;
  alpha: number;
  active: boolean;
}

interface LinkRenderData {
  simulationData: SimLink;
  color: string;
  alpha: number;
  active: boolean;
  /** 边宽倍率：全量恒 1（=this.edgeWidth）；trunk 聚合边 = 1+log2(weight) */
  widthMult: number;
}

type TweenNode = { update: (time: number) => void; stop: () => void };

/** 外环是簇的一部分，取景、标签和点击区域都要包含它。 */
function nodeOuterRadius(n: SimNode): number {
  return n.trunkCluster ? n.radius + RING_GAP + trunkRingWidth(n.radius) : n.radius;
}

export function nodeColorFor(
  nodeType: string | null | undefined,
  linkCount: number,
  theme: ThemeColors,
): string {
  if (nodeType) return NODE_TYPE_GROUP_COLORS[nodeTypeGroup(nodeType)];
  if (linkCount === 0) return theme.isolated;
  return theme.node;
}

// ── Constants（Quartz 配方）──

const LABEL_FONT = 'Inter, PingFang SC, -apple-system, sans-serif';
const LABEL_FONT_SIZE = 12;
/** 焦点模式下非邻居的淡出透明度（hover / 选中） */
const FADE_ALPHA_HOVER = 0.2;
const FADE_ALPHA_SELECTED = 0.08;
/** hover 细化两档：非关联节点尺寸保留比例（hover 75%，选中 60%） */
const HOVER_DIM_SIZE_RATIO = 0.25;
const FOCUS_DIM_SIZE_RATIO = 0.4;
/** 焦点节点放大倍数（hover 1.2×，选中 1.4×）；hover 时关联节点微缩 */
const HOVER_NODE_SCALE = 1.2;
const SELECTED_NODE_SCALE = 1.4;
const HOVER_ACTIVE_SCALE = 0.85;
/** hover 离开后的迟滞（ms）：跨节点移动时防高亮闪烁 */
const HOVER_LINGER_MS = 150;
/** 单击判定：按下→抬起指针位移 ≤ 该值（canvas CSS px）才算点击，避免快速拖拽误触跳转 */
const CLICK_MOVE_TOLERANCE = 4;
/** 位移场安装阈值：mousedown 不装位移场，位移超过该值（canvas CSS px）才装（=单击零力零运动） */
const DRAG_THRESHOLD = 4;
/** collide 迭代：静止时 3（质量优先），位移场期降到 1（拖拽降质）。值自 contracts recipe（H3 单一来源）。 */
const COLLIDE_ITERATIONS = GRAPH_LAYOUT_RECIPE.collideIterations;
/** 标签 LOD（H2 统一规则 labelLod.ts）：屏幕直径阈值 + 同屏可见总数上限（防汤，代拍 B） */
const LABEL_MIN_SCREEN_DIAMETER = 8;
const LABEL_MAX_ONSCREEN = 60;
/** 标签与节点顶部的屏幕间距（px，不随缩放变化） */
const LABEL_GAP_SCREEN = 4;
/** 标签碰撞检测的四周留白（stage-local 单位） */
const LABEL_PAD = 2;
const K_MIN = 0.1;
const K_MAX = 4;
const FIT_PADDING = 80;
/** 出图：内容四周留白（屏幕 px，换算成 world 单位后使用） */
const EXPORT_MARGIN_SCREEN = 48;
/** 出图：目标输出长边（device px）；不卡死，实际受 1:1 下限与 4096 上限夹逼 */
const EXPORT_TARGET_LONG_EDGE = 2000;
/** v6 配方：forceX/Y 谐波约束强度 —— 让长弹簧向心屈服，整体紧凑、局部由 collide 撑开。值自 contracts recipe（H3 单一来源） */
const CONTAIN_STRENGTH = GRAPH_LAYOUT_RECIPE.containStrength;
// collide 半径公式（×5+4 封顶 100）与 COLLIDE_PAD 已移 graphUtils（单一来源，mini-sim/worker 共用）
/** manyBody 电荷分母下限：d<DISTANCE_MIN 时按 DISTANCE_MIN 计，封顶 1/d² 电荷爆（拖拽级联的节点瞬时重叠加速）。值自 contracts recipe（H3 单一来源） */
const DISTANCE_MIN = GRAPH_LAYOUT_RECIPE.distanceMin;
/** trunk 仿真固定配方（设计 §4.2 评审 #6：几十个对象的布局语义与全量图不同，
 *  用户调的 forces 只为全量图生效）：强排斥撑开 + 中距弹簧 + 同步 settle 到位 */
const TRUNK_FORCE = {
  centerStrength: 0.1,
  repelStrength: -800,
  linkStrength: 0.4,
  linkDistance: 140,
  /** 同步 settle 上限 tick 数（~30 对象实际远小于此，毫秒级） */
  settleTicks: 400,
} as const;
/** 聚合边权重查表的 pairKey 分隔符（与 daemon graph-communities 同款 NUL 转义写法——
 *  别用裸 \x00 字节：源码会被工具判成二进制，grep 静默零命中） */
const TRUNK_PAIR_SEP = '\u0000';
/** 簇团单击派发延迟（ms）：给双击留出取消窗——双击簇团 no-op（T2 deferred minor）。
 *  成员/hub 单击零延迟（打开文件铁律不等待）。 */
const TRUNK_CLUSTER_CLICK_DEFER_MS = 250;
// ── 进入式导航（T2）：zoom-through 场景过渡 + 场景 stagger（钉死值，见 task-2-brief）──
/** 场景过渡单程时长（ms）：进入/退出各一段相机动画 */
const TRANSITION_MS = 430;
/** 过渡目标缩放的取景占比：锚圆直径占视口短边比例 */
const TRANSITION_K_FILL = 0.75;
/** 场景 stagger 单节点延迟封顶（ms）：巨场景不线性拉长入场 */
const TRANSITION_STAGGER_CAP_DELAY = 400;
/** 场景 stagger 参与 tween 的节点数上限：超出保持 alpha 1（巨簇护栏） */
const TRANSITION_STAGGER_MAX_NODES = 200;

export class PixiGraphEngine {
  private container: HTMLElement;
  private app!: Application;
  private canvas!: HTMLCanvasElement;
  private stage!: Container;
  private labelsLayer!: Container<Text>;
  private nodesLayer!: Container<ContainerChild>;
  private linkLayer!: Container;
  private edgeBatch: EdgeBatch | null = null;
  private dotTexture?: Texture;
  private large = false;
  private groups: readonly string[][] = [];
  private springs: LocalSprings | null = null;
  private vaultId: string | null = null;
  private layout: LayoutStore | null = null;
  private layoutRestored = false;
  private layoutMissing = false;
  private layoutRevision = 0;
  /** 只记录手动移动镜头，入场动画不能让在途的成员布局失效。 */
  private cameraGestureRevision = 0;
  private zoomTimer: ReturnType<typeof setTimeout> | null = null;
  private wheelDelta = 0;
  private wheelStartedBeyondFit = false;
  private wheelAnchor: string | null = null;
  private fitScale = 1;
  /** P0-2：全部边共用这一个 Graphics（替代 per-link Graphics，23k 边 23k→1 显示对象） */
  private edgesGfx!: Graphics;
  private selectionGfx!: Graphics;

  private theme: ThemeColors;
  private forces: ForceParams;
  private nodeScale: number;
  private edgeWidth: number;

  private sim: Simulation<SimNode, SimLink> | null = null;
  private nodes: SimNode[] = [];
  private links: SimLink[] = [];
  private nodeById = new Map<string, SimNode>();
  private adjacency = new Map<string, Set<string>>();
  private nodeRenderData: NodeRenderData[] = [];
  private linkRenderData: LinkRenderData[] = [];

  private tweens = new Map<string, TweenNode>();

  private hoveredNodeId: string | null = null;
  private selectedId: string | null = null;
  /** hover 离开迟滞定时器（150ms）：跨节点移动时防高亮闪烁 */
  private hoverLingerTimer: ReturnType<typeof setTimeout> | null = null;

  private callbacks: EngineCallbacks = {};
  private destroyed = false;
  private paused = false;
  private resizeObserver: ResizeObserver | null = null;

  private width = 0;
  private height = 0;

  private zoomBehavior!: ZoomBehavior<HTMLCanvasElement, unknown>;
  private currentTransform: ZoomTransform = zoomIdentity;
  private suppressZoom = false;
  private viewportAnim: {
    fromTx: number;
    fromTy: number;
    fromK: number;
    toTx: number;
    toTy: number;
    toK: number;
    startTime: number;
    durationMs: number;
    /** 动画自然跑完时的回调（zoom-through 场景过渡的两段接力；用户手势清 anim 时不调） */
    onDone?: () => void;
  } | null = null;

  /** 下一次 setData 是否让同名节点继承当前坐标（一次性开关，读取后立刻复位）。
   *  刷新（库变了）要继承——否则「只加了一个文件、整个布局重炸」；换 vault 不能继承——
   *  两个库的图没有可比性，沿用旧坐标会让新库长成旧库的形状。 */
  private inheritPositions = true;
  /** H3 布局种子（daemon 预跑 positions）：仅全量模式消费，setData 注入、trunk 不吃。 */
  private pendingSeed: Map<string, { x: number; y: number }> | null = null;
  private hasUserInteracted = false;
  private hasFitFirstLayout = false;
  private refitTimer: ReturnType<typeof setTimeout> | null = null;
  /** 仿真收敛后要执行的取景（见 reframeAfterSettle）；用户中途交互则放弃 */
  private pendingReframe: (() => void) | null = null;
  private rafId = 0;
  private dragStartTime = 0;
  private dragging = false;
  /** drag start 时的指针位置（canvas CSS px），单击位移判定用 */
  private dragStartXY: { x: number; y: number } | null = null;

  // ── 拖拽近流体（P0-1）状态 ──
  /** 被拖节点在 mousedown 时的图坐标（累计位移与单击判定基准） */
  private dragNodeAnchor: { x: number; y: number } | null = null;
  /** 近流体是否已启动——过 DRAG_THRESHOLD 才 true（单击路径恒 false → 零力零运动） */
  private dragFluidActive = false;
  /** 被拖节点 id */
  private dragNodeKey: string | null = null;
  /** 移动降质：true 时隐藏标签 + collide→1 + minimap 暂停 */
  private motionMode = false;

  // ── trunk 模式（T2）──
  /** 跟随实际换景更新，避免过渡动画、搜索直达或后台刷新时套用上一层的颜色。 */
  private layer: GraphLayer = 'notes';
  private get trunkMode() { return this.layer === 'trunk'; }
  private readonly colorSettings = {
    colorBy: DEFAULT_SETTINGS.colorBy,
    clusterColorBy: DEFAULT_SETTINGS.clusterColorBy,
  };
  private get colorMode() { return graphColorMode(this.layer, this.colorSettings); }
  /** 社区编号 → 当前主题调色板下标 */
  private communityPaletteIdx = new Map<number, number>();
  /** 缓存的社区级键与跨社区边权重（setData 计算一次，主题切换零重跑 Louvain/全量边 map） */
  private cachedCommRanks = new Map<string, number>();
  private cachedCommEdges: Array<{ source: string; target: string; weight: number }> = [];

  // ── 进入式导航（T2）：zoom-through 场景过渡状态 ──
  /** 场景过渡进行中（两段相机动画的接力期）：期间 playSceneTransition 再次调用被忽略（不排队）；
   *  用户 zoom 手势立即清零（不让过渡卡死导航）。 */
  private transitionActive = false;
  /** enter 过渡的未决换景（终审/OCR 修复）：swap 挂在第一段 onDone 上，用户 zoom 的
   *  cancelTransition 置 viewportAnim=null 会连带杀掉 onDone → swap 永久丢失、画面与
   *  导航栈脱节。记下来，cancelTransition 兜底补执行（swap 内部已对新场景瞬时 fit，
   *  相机静默落位，不再续动画）。 */
  private pendingSwap: (() => void) | null = null;
  /** 兜底换景代次（防串台）：cancelTransition 排队兜底后，若同一手势里宿主又同步开了
   *  新过渡/直换（playSceneTransition / setData / setTrunkData），旧兜底作废——那是
   *  更新的用户意图，不能被微任务里的旧换景覆盖。 */
  private swapGen = 0;

  // ── trunk 场景（进入式导航 T3：就地展开机器已删，引擎只认「当前场景」）──
  /** 当前 trunk 场景（分段环绘制 / getTrunkClustersInfo 用；setTrunkData 存、setData 清） */
  private trunkSceneRef: TrunkScene | null = null;
  /** 簇团单击的延迟派发定时器（双击取消窗） */
  private trunkClickDefer: ReturnType<typeof setTimeout> | null = null;

  private renderListeners = new Set<() => void>();
  private rankedLabels: NodeRenderData[] = [];
  private orderedLabels: NodeRenderData[] = [];
  private previousLabels: NodeRenderData[] = [];

  // ── P0-1 帧循环脏标记（失效协议，T2 trunk 渲染沿用）──
  /** 几何动了（sim tick / 拖拽钉点 / 孤立重铺 / resize / nodeScale）→ 重写节点位置 + 重画边 */
  private geometryDirty = true;
  private geometryRevision = 0;

  getGeometryRevision(): number {
    return this.geometryRevision;
  }
  /** 只有变换动了（zoom/pan/fit/视口动画）→ 只同步标签 + minimap + 选中环，边几何不失效 */
  private transformDirty = true;
  /** 边样式动了（hover 边 alpha tween 逐帧变 / color 即时切）→ 只重画边 */
  private edgesDirty = false;
  /** 选中态变了（selectNode / 点空白清除）→ 只重画选中环 */
  private selectionDirty = true;
  /** hover tween 活动窗口的截止时刻（rAF 时钟）：期间帧必须照常上屏，过后可跳过 render */
  private tweenUntil = 0;
  /** getSnapshot 的节点数组缓冲（P0-3 搭车）：长度不变时原地改写，消 minimap 每帧大库对象分配 */
  private snapshotBuf: { key: string; x: number; y: number }[] = [];

  private constructor(container: HTMLElement, opts: EngineOptions) {
    this.container = container;
    this.theme = opts.theme;
    this.forces = { ...opts.forces };
    this.nodeScale = opts.nodeScale;
    this.edgeWidth = opts.edgeWidth;
  }

  static async create(container: HTMLElement, opts: EngineOptions): Promise<PixiGraphEngine> {
    const engine = new PixiGraphEngine(container, opts);
    await engine.init();
    return engine;
  }

  private async init(): Promise<void> {
    this.width = this.container.clientWidth;
    this.height = this.container.clientHeight;

    const app = new Application();
    await app.init({
      resizeTo: this.container,
      antialias: true,
      autoStart: false, // 手动 rAF 驱动渲染（quartz 同款）
      autoDensity: true,
      background: this.theme.bg,
      preference: 'webgl',
      resolution: window.devicePixelRatio,
    });
    if (this.destroyed) {
      app.destroy(true);
      return;
    }
    this.app = app;
    this.width = app.screen.width;
    this.height = app.screen.height;
    this.canvas = app.canvas;
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.container.appendChild(this.canvas);

    this.stage = app.stage;
    // passive：stage 自身不发射事件，但子节点（节点 Graphics）可命中测试
    // （不能用 'none' —— 会剪枝整棵子树，子节点 hover 全部失效）
    this.stage.eventMode = 'passive';

    this.linkLayer = new Container({ zIndex: 1, isRenderGroup: true, sortableChildren: true });
    this.nodesLayer = new Container({ zIndex: 2, isRenderGroup: true });
    this.labelsLayer = new Container<Text>({ zIndex: 3, isRenderGroup: true });
    this.stage.addChild(this.linkLayer, this.nodesLayer, this.labelsLayer);

    this.selectionGfx = new Graphics();
    this.nodesLayer.addChild(this.selectionGfx);

    // edgesGfx 必须在首帧前存在：rAF 循环（下方启动）早于首次 rebuildRendering，
    // 而 renderFrame 每帧都调 redrawEdges——否则首帧 TypeError 且抛点在 rAF 重新
    // 排队之前，整个渲染循环永久死亡（实测：相机/搜索 4 个 spec 超时的根因）。
    // selectionGfx 同款模式：init 建一份，rebuildRendering 清层后重建。
    this.edgesGfx = new Graphics({ interactive: false, eventMode: 'none' });
    this.linkLayer.addChild(this.edgesGfx);

    this.bindZoomAndDrag();
    this.bindNativeEvents();

    this.rafId = requestAnimationFrame(this.renderFrame);

    this.resizeObserver = new ResizeObserver(() => {
      this.width = this.container.clientWidth;
      this.height = this.container.clientHeight;
      this.app.renderer.resize(this.width, this.height);
      // resize 后必须立即补一帧：renderer.resize 只重设 canvas 尺寸、不重绘，而
      // ResizeObserver 回调在 rAF 之后、上屏之前执行——清空的 backing store 会
      // 直接合成上屏。引擎 background 不透明 → WebGL context alpha:false →
      // 清空帧 = 不透明纯黑。拖拽侧边栏（目录框/停靠对话面板，逐帧 resize）时
      // 表现为图谱持续闪黑屏；窗口 resize 同理。Pixi 官方 ResizePlugin 的
      // resize() 就是 resize 后紧跟 render() 的成对模式。
      this.geometryDirty = true; // cx/cy 变 → 所有 stage-local 坐标全变（#411 同步补帧保留）
      this.app.renderer.render(this.stage);
    });
    this.resizeObserver.observe(this.container);
  }

  // ── Public API ──

  setCallbacks(cb: EngineCallbacks): void {
    this.callbacks = cb;
  }

  setLayoutVault(id: string | null): void {
    this.vaultId = id;
  }

  /** Pause/resume the render loop and force simulation, keeping node positions
   *  and viewport intact. Used when the graph tab is tabbed-away but kept alive —
   *  stop burning rAF/CPU on a hidden canvas without losing the layout state. */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.clearWheelGesture();
      cancelAnimationFrame(this.rafId);
      this.sim?.stop();
      // A hidden pane has zero size — don't let it resize the renderer to 0.
      this.resizeObserver?.disconnect();
    } else {
      this.rafId = requestAnimationFrame(this.renderFrame);
      // Only resume motion if the sim was still settling; otherwise just
      // re-render the static layout (no re-motion jitter after a pause).
      if (this.sim && this.sim.alpha() > 0) this.sim.restart();
      this.resizeObserver?.observe(this.container);
    }
  }

  setData(
    nodes: EngineNode[],
    edges: EngineEdge[],
    seed?: Map<string, { x: number; y: number }>,
    opts?: { staggerMs?: number; fitNow?: boolean; groups?: readonly string[][]; layer?: 'notes' | 'members' },
  ): void {
    if (this.destroyed) return;
    this.layer = opts?.layer ?? 'notes';
    this.trunkSceneRef = null; // 换景清残影：getTrunkClustersInfo 等观测口不得读旧场景
    this.swapGen++; // 直换接管：作废 cancelTransition 排队的兜底换景
    this.clearTrunkClickDefer(); // 换景取消未派发的簇单击 defer（旧簇 id 不得拽进新场景）
    this.pendingSeed = seed ?? null;
    this.groups = opts?.groups ?? [];
    this.buildAndRender(
      nodes,
      edges,
      null,
      false,
      opts?.fitNow ?? false,
    );
    // 场景 stagger（进入式导航 T2）：成员层进入时逐节点淡入；motionMode 降质 = 直接落位
    const staggerMs = opts?.staggerMs ?? 0;
    if (staggerMs > 0 && !this.motionMode) this.applySceneStagger(staggerMs);
  }

  /**
   * 进入/重建 trunk 场景（T2，设计 §4.2）：hub = 常规节点（真实度数 → 大半径），
   * 簇团 = blob 节点（trunkCluster 标记：半径 4+√size、簇色、标签常显），聚合边带
   * trunkWeight（宽 1+log2）。固定力参 TRUNK_FORCE + 同步 settle + 立即 fit——
   * 几十个对象毫秒级到位，不跑「先落位、收敛后再取景」的三段式。
   */
  setTrunkData(scene: TrunkScene, opts?: { preserveViewport?: boolean; staggerMs?: number }): void {
    if (this.destroyed) return;
    this.layer = 'trunk';
    this.swapGen++; // 直换接管：作废 cancelTransition 排队的兜底换景
    this.clearTrunkClickDefer(); // 换景取消未派发的簇单击 defer（旧簇 id 不得拽进新场景）
    this.pendingSeed = null;
    this.trunkSceneRef = scene;
    const nodes: EngineNode[] = [
      ...scene.hubs.map((h) => ({
        key: h.key,
        label: h.label,
        path: h.path,
        linkCount: h.linkCount,
        nodeType: h.nodeType,
      })),
      ...scene.clusters.map((c) => ({
        key: c.id,
        label: c.label,
        path: '',
        linkCount: 0,
        trunkCluster: { size: c.size },
      })),
    ];
    const edges: EngineEdge[] = scene.links.map((l) => ({ source: l.source, target: l.target }));
    this.buildAndRender(nodes, edges, scene, opts?.preserveViewport ?? false);
    // 场景 stagger（进入式导航 T2）：逐节点淡入；motionMode 降质 = 直接落位
    const staggerMs = opts?.staggerMs ?? 0;
    if (staggerMs > 0 && !this.motionMode) this.applySceneStagger(staggerMs);
  }

  /** E2E：当前场景簇清单（id/size/是否复合）——进入式导航的「点谁可进」观测口。
   *  只列当前场景顶层（L1 子簇场景的 trunkSceneRef 就是派生场景，天然即顶层）。 */
  getTrunkClustersInfo(): Array<{ id: string; size: number; hasChildren: boolean }> {
    const out: Array<{ id: string; size: number; hasChildren: boolean }> = [];
    for (const c of this.trunkSceneRef?.clusters ?? []) {
      out.push({ id: c.id, size: c.size, hasChildren: !!c.children?.length });
    }
    return out;
  }

  /** 退回全量（setData 会隐式调用；显式调用用于宿主在 setData 前清理） */
  clearTrunk(): void {
    this.layer = 'notes';
  }

  getTrunkMode(): boolean {
    return this.trunkMode;
  }

  /** 高亮某簇（搜索命中簇名）：语义=选中该 trunk 对象（选中环+邻域高亮+其余压暗）。null 清除。 */
  highlightTrunkCluster(id: string | null): boolean {
    if (id === null) {
      this.selectedId = null;
      this.selectionDirty = true;
      this.updateFocusAndRender();
      return true;
    }
    return this.selectNode(id);
  }

  // ── 进入式导航（T2）：zoom-through 场景过渡 ──

  /**
   * 进入/退出过渡（demo §enter/back）：dir='enter' 先在被点圆（换景前场景）原地放大铺满
   * （430ms easeOut）→ swap() 换景 → 新场景从画布中心深缩放位退回 fit（430ms）；
   * dir='exit' 先 swap()（瞬时 fit）→ 从锚点圆（新场景坐标）深缩放位退回 fit（430ms）。
   * 锚点解析失败 / prefers-reduced-motion / motionMode → 直接 swap()（无动画）。
   * transitionActive 期间再次调用 → 忽略（不排队）。
   */
  playSceneTransition(dir: 'enter' | 'exit', swap: () => void, anchorClusterId: string): void {
    if (this.transitionActive) return; // 过渡中：忽略（不排队、不 swap）
    this.swapGen++; // 新过渡接管：作废 cancelTransition 排队的兜底换景
    // 早退：无动画直接换景（matchMedia 不存在按 true = 减动效环境不放动画）
    const reduceMotion =
      typeof window.matchMedia !== 'function' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion || this.motionMode) {
      swap();
      return;
    }
    if (dir === 'enter') this.runEnterTransition(swap, anchorClusterId);
    else this.runExitTransition(swap, anchorClusterId);
  }

  /** 换景交叉淡化覆盖层（换景前最后一帧快照；destroy 兜底清理用）。 */
  private swapFadeOverlay: HTMLElement | null = null;
  /** enter 俯冲尾段的预截帧定时器（onDone 用它的成品，接缝处零阻塞；destroy 清理）。 */
  private swapShotTimer: ReturnType<typeof setTimeout> | null = null;
  /** 预截帧成品（enter 专用：onDone 时若已在手则零阻塞开溶解）。 */
  private swapPrefetchedShot: HTMLCanvasElement | null = null;

  /** 截当前视口一帧（1x，clearColor 铺底）；失败返回 null（调用方退化硬切）。 */
  private captureViewportShot(): HTMLCanvasElement | null {
    try {
      const view = viewportWorldRect(this.getViewport(), { w: this.width, h: this.height });
      return this.app.renderer.extract.canvas({
        target: this.stage,
        frame: new Rectangle(view.x, view.y, view.w, view.h),
        // dpr≤2（round 6）：retina 上 1x 快照被 CSS 拉伸 2 倍，溶解段整体发糊——观感
        // 折损在读屏最久的过渡层上。direct canvas 无 toDataURL 编码（旧 ~百 ms 卡顿的
        // 大头），2x 提取只贵几 ms，且落在预截帧（俯冲尾段）上不可感知。
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        antialias: true,
        clearColor: this.theme.bg,
      }) as unknown as HTMLCanvasElement;
    } catch {
      return null;
    }
  }

  /** demo 同款交叉淡化的单 stage 实现：换景前截当前视口一帧 → DOM 覆盖层盖在画布上层，
   *  渐隐期间新场景在下层同时长出/缩出——旧画面「渐变消失」与新建构重叠（真机验收反馈：
   *  无淡化时读作「先消失再长出」两次切换）。两种形态（真机验收 round 3 拍板）：
   *  - enter（zoomWhileFade）：边放大边溶解 400ms——旧场景继续向用户扑来（scale 1→1.45），
   *    线性渐隐前段保实感；与新场景 430ms 长出期几乎全程重叠，串行两段并成一次交叉淡化。
   *  - exit：240ms 纯淡出（用户已认可的形态，勿动）。
   *  shot 缺失时现场截帧（enter 正常路径走预截帧，接缝零阻塞——真机验收 round 4）。 */
  private playSwapCrossfade(opts?: { zoomWhileFade?: boolean; shot?: HTMLCanvasElement }): void {
    try {
      const shot = opts?.shot ?? this.captureViewportShot();
      if (!shot) return;
      const zoom = opts?.zoomWhileFade === true;
      // 快照 canvas **直接挂载**（零 PNG 编码——toDataURL 曾是接缝 ~百 ms 卡顿的大头）：
      // 外层 div 管定位/过渡，内层先铺一张主题底色 div、快照 canvas 原样 inset:0 盖上。
      const overlay = document.createElement('div');
      overlay.setAttribute('data-graph-swap-fade', '');
      const frameCss = 'position:absolute;inset:0;width:100%;height:100%;';
      overlay.style.cssText = zoom
        ? // 边放大边溶解：scale 走 ease-out（扑来动作前快后缓）；opacity 线性（前段保实感）
          'position:absolute;inset:0;pointer-events:none;z-index:3;opacity:1;' +
          'transform-origin:center;transition:opacity 400ms linear,transform 400ms ease-out;'
        : 'position:absolute;inset:0;pointer-events:none;z-index:3;opacity:1;' +
          'transition:opacity 240ms ease-out;';
      const inner = document.createElement('div');
      inner.style.cssText = frameCss + `background-color:${this.theme.bg};`;
      overlay.appendChild(inner);
      shot.style.cssText = frameCss;
      overlay.appendChild(shot);
      this.swapFadeOverlay?.remove(); // 上一枚仍在飞（理论不可达——transitionActive 闸）也要让位
      this.swapFadeOverlay = overlay;
      this.container.appendChild(overlay);
      requestAnimationFrame(() => {
        overlay.style.opacity = '0';
        if (zoom) overlay.style.transform = 'scale(1.45)';
      });
      const remove = (): void => {
        if (this.swapFadeOverlay === overlay) this.swapFadeOverlay = null;
        overlay.remove();
      };
      overlay.addEventListener('transitionend', remove, { once: true });
      setTimeout(remove, zoom ? 800 : 700); // 兜底：transitionend 被吞（标签页休眠等）
    } catch {
      // 截帧失败 = 退化为无淡化硬切（原观感）
    }
  }

  /** enter：被点圆（换景前场景）原地放大铺满 → swap → 新场景从画布中心深缩放位退回 fit。 */
  private runEnterTransition(swap: () => void, anchorClusterId: string): void {
    // 锚点取**换景前**场景（被点的那个 blob）；缺失/无坐标 → 无动画换景
    const anchor = this.nodeById.get(anchorClusterId);
    if (!anchor || anchor.x == null || anchor.y == null) {
      swap();
      return;
    }
    this.transitionActive = true;
    this.pendingSwap = swap; // 第一段被打断时由 cancelTransition 兜底补执行
    const kEnd = this.transitionKEnd(anchor.radius);
    const { tx, ty } = this.centerTransformOn(anchor.x, anchor.y, kEnd);
    // 进入过渡的 kEnd 远超 K_MAX：clampK=false（瞬时相机位；用户手势仍受 d3-zoom scaleExtent 约束）
    this.animateToViewport(tx, ty, kEnd, TRANSITION_MS, { clampK: false });
    // 预截帧（真机验收 round 4）：俯冲还剩 ~50ms 时（easeCubicOut(0.88)≈99.8%，画面已一致）
    // 就把换景帧截好——截帧阻塞落在动画尾巴上（不可感知），接缝处不再有可见定格。
    // 定时器与 onDone 都在主线程：重载下二者同步滑移，顺序恒成立；未触发则 onDone 现场截兜底。
    this.swapPrefetchedShot = null;
    if (this.swapShotTimer) clearTimeout(this.swapShotTimer);
    this.swapShotTimer = setTimeout(() => {
      this.swapShotTimer = null;
      this.swapPrefetchedShot = this.captureViewportShot();
    }, TRANSITION_MS - 50);
    if (this.viewportAnim) {
      this.viewportAnim.onDone = () => {
        this.pendingSwap = null; // 正常路径消费
        if (this.swapShotTimer) {
          clearTimeout(this.swapShotTimer);
          this.swapShotTimer = null;
        }
        const shot = this.swapPrefetchedShot ?? undefined;
        this.swapPrefetchedShot = null;
        this.playSwapCrossfade({ zoomWhileFade: true, shot }); // 预截帧边放大边溶解（接缝零阻塞）
        // 让渡两帧再换景（round 6 探针实证）：playSwapCrossfade 的 rAF 在本帧提交淡出
        // 样式，帧末 paint 后 transition 生效并移交合成线程；下一帧才进换景重活。
        // 旧序把 setTrunkData/setData 的同步构建压在淡出提交之前——构建阻塞主线程
        // 期间（实测 85 成员层 236ms、531 成员 532ms）rAF 全饿死，接缝定格为一张
        // 不动的实心帧（「衔接不流畅」的机械根因）。重构后构建阻塞期间淡出/放大由
        // 合成线程继续走，定格窗缩到 ~两帧（33ms，不可感知）。
        const gen = ++this.swapGen;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            // 两帧窗内被直换/新过渡/取消兜底接管（swapGen 变动）或已销毁 → 这里的
            // 换景作废（接管方已按新语义推送场景；不变量同 cancelTransition 兜底）
            if (this.destroyed || gen !== this.swapGen) return;
            swap(); // 换景（宿主内部已对新场景瞬时 fit，fit 取换景后的真值）
            const fit = this.getViewport();
            // 第二段 = demo 同语义：新场景以缩小尺寸从被点圆位置（屏幕中心）**长出**——
            // 相机 k 继续升高，两段同向「向前飞」（真机验收反馈：原「深缩放位反向缩出」的
            // 态感根因 = 换景后起点落在簇间空隙的空白放大帧 + 相机方向反转）。
            // 长出因子钳 6-14：起点占终态 7-17%，场景整体初始即可见（demo 1/sTo 同量级）。
            const grow = Math.min(Math.max(kEnd / fit.k, 6), 14);
            const k0 = fit.k / grow;
            const from = this.centerTransformOn(0, 0, k0);
            this.setTransform(from.tx, from.ty, k0);
            this.animateToViewport(fit.tx, fit.ty, fit.k, TRANSITION_MS);
            if (this.viewportAnim) {
              this.viewportAnim.onDone = () => {
                this.transitionActive = false;
              };
            }
          });
        });
      };
    }
  }

  /** exit：先 swap（瞬时 fit）→ 从锚点圆（新场景坐标）深缩放位退回 fit。 */
  private runExitTransition(swap: () => void, anchorClusterId: string): void {
    this.transitionActive = true;
    this.playSwapCrossfade(); // 截**换景前**最后一帧做溶解层（240ms 纯淡出——用户已认可形态，勿改）
    swap();
    const fit = this.getViewport();
    // 锚点在**新场景**里解析：被弹簇正是新场景里的一个 blob（完整 id 直查；
    // topIdOf 兜底根场景——一级 blob 在根场景的旧语义）。缺失 → 已换景，清标志收尾
    const anchor = this.nodeById.get(anchorClusterId) ?? this.nodeById.get(topIdOf(anchorClusterId));
    if (!anchor || anchor.x == null || anchor.y == null) {
      this.transitionActive = false;
      return;
    }
    const kEnd = this.transitionKEnd(anchor.radius);
    const { tx, ty } = this.centerTransformOn(anchor.x, anchor.y, kEnd);
    this.setTransform(tx, ty, kEnd);
    this.animateToViewport(fit.tx, fit.ty, fit.k, TRANSITION_MS);
    if (this.viewportAnim) {
      this.viewportAnim.onDone = () => {
        this.transitionActive = false;
      };
    }
  }

  /** 过渡中断清理（用户 zoom 手势 / 宿主数据推送 / destroy）：相机动画与过渡标志一起清，
   *  不让过渡卡死导航。T3 提为 public——页面数据推送 effect 在任何 push 前先调它。
   *  enter 第一段被中断且换景未执行 → 兜底补执行（微任务里跑：不在 d3-zoom 事件回调
   *  里同步重建场景；swap 内部已对新场景瞬时 fit，相机静默落位不续动画）。 */
  cancelTransition(): void {
    this.transitionActive = false;
    this.viewportAnim = null;
    const swap = this.pendingSwap;
    this.pendingSwap = null;
    if (!swap) return;
    const gen = ++this.swapGen;
    queueMicrotask(() => {
      // 期间有新过渡/直换接管（gen 变动）或已销毁 → 旧兜底作废
      if (this.destroyed || gen !== this.swapGen) return;
      swap();
    });
  }

  /** 取消未派发的簇单击 defer（换景时调用：点簇后 250ms 窗内换景，旧簇 id 不得拽进新场景）。 */
  private clearTrunkClickDefer(): void {
    if (this.trunkClickDefer) {
      clearTimeout(this.trunkClickDefer);
      this.trunkClickDefer = null;
    }
  }

  /** 过渡目标缩放：锚圆直径铺满视口短边 ×TRANSITION_K_FILL（r 钳下限 4 防小圆爆 k）。 */
  private transitionKEnd(r: number): number {
    return (Math.min(this.width, this.height) * TRANSITION_K_FILL) / (2 * Math.max(r, 4));
  }

  /** focusNode 同款居中公式：把世界点 (x, y) 摆到画布中心所需的 (tx, ty)。 */
  private centerTransformOn(x: number, y: number, k: number): { tx: number; ty: number } {
    return {
      tx: this.width / 2 - (x + this.width / 2) * k,
      ty: this.height / 2 - (y + this.height / 2) * k,
    };
  }

  /**
   * 场景 stagger（进入式导航 T2）：逐节点 alpha 0→1（150ms），延迟 = min(i × staggerMs,
   * TRANSITION_STAGGER_CAP_DELAY)；i ≥ TRANSITION_STAGGER_MAX_NODES 不建 tween（保持
   * alpha 1，巨簇护栏）。挂 'scene-stagger' key + 抬升 tweenUntil（期间帧照常上屏）。
   */
  private applySceneStagger(staggerMs: number): void {
    const group = new Group();
    let maxEnd = 0;
    this.nodeRenderData.forEach((rd, i) => {
      if (i >= TRANSITION_STAGGER_MAX_NODES) return; // 巨簇护栏：不建 tween、保持 alpha 1
      rd.gfx.alpha = 0;
      const delay = Math.min(i * staggerMs, TRANSITION_STAGGER_CAP_DELAY);
      const holder = { t: 0 };
      group.add(
        new Tween(holder)
          .to({ t: 1 }, 150)
          .delay(delay)
          .onUpdate(() => {
            rd.gfx.alpha = holder.t;
          }),
      );
      maxEnd = Math.max(maxEnd, delay + 150);
    });
    if (group.getAll().length === 0) return;
    group.getAll().forEach((tw) => tw.start());
    this.tweens.get('scene-stagger')?.stop();
    this.tweens.set('scene-stagger', makeTweenNode(group));
    this.tweenUntil = Math.max(this.tweenUntil, performance.now() + maxEnd + 100);
  }

  /** setData/setTrunkData 共用主体：SimNode/SimLink 构建 + rebuild + 首 fit（trunk 另做同步 settle）。
   *  fitNow（进入式导航 T2）：即使首 fit 已做过也强制取景——成员层进入时 trunk 已置过
   *  hasFitFirstLayout=true，不显式 fit 则过渡第二段算到的 fit 是旧视口。 */
  private buildAndRender(
    nodes: EngineNode[],
    edges: EngineEdge[],
    trunk: TrunkScene | null,
    preserveViewport = false,
    fitNow = false,
  ): void {
    this.clearWheelGesture();
    this.springs = null;
    this.dragFluidActive = this.dragging = this.motionMode = false;
    this.dragStartXY = this.dragNodeAnchor = null;
    this.dragNodeKey = null;
    this.pendingReframe = null;
    this.large = !trunk && nodes.length >= LARGE_GRAPH_NODES;
    if (trunk) this.groups = [];
    // 上一批节点（此刻 this.nodeById 还是旧的）——用来给同名节点播种坐标。
    // 读的是「用户眼前这份布局」而非某个初始快照：布局被拖过、平移过，都该被继承。
    const prevNodes = this.inheritPositions ? this.nodeById : null;
    this.inheritPositions = true;

    const nodeById = new Map<string, SimNode>();
    const simNodes: SimNode[] = [];
    // H3 布局种子只在全量模式生效（trunk 是固定配方的另一套世界）
    const seed = trunk === null ? this.pendingSeed : null;
    for (const n of nodes) {
      const prev = prevNodes?.get(n.key);
      const seeded = seed?.get(n.key);
      simNodes.push({
        id: n.key,
        // 画布显示文本：簇 blob 截到 32 显示列（防长名挤掉邻居标签——英文库簇名
        // 能到 57 列）；普通节点/数据里的 label 恒为全名（面包屑/浮卡/搜索用全名）
        text: n.trunkCluster ? truncateTrunkLabel(n.label) : n.label,
        path: n.path,
        linkCount: n.linkCount,
        nodeType: n.nodeType ?? null,
        dead: n.dead,
        trunkCluster: n.trunkCluster,
        radius: this.radiusOf(n),
        // 老节点从原位继续仿真（刷新只微调，不重炸）；新节点优先吃布局种子
        // （daemon 预跑的近终态坐标——「出生定形」），无种子才交给 d3 默认散布。
        x: prev?.x ?? seeded?.x,
        y: prev?.y ?? seeded?.y,
        vx: prev?.vx ?? (seeded ? 0 : undefined),
        vy: prev?.vy ?? (seeded ? 0 : undefined),
      });
    }
    for (const n of simNodes) nodeById.set(n.id, n);
    this.nodes = simNodes;
    this.nodeById = nodeById;

    // 数据集更换后，指向已不存在 key 的选择/悬停必须清除——否则 focusId 永不命中，
    // updateFocus 会把全图压进焦点淡出档（trunk 选中簇 c1 → 切全量后全图压暗的串味，
    // 终审 Important-2；同一防线也覆盖「筛选滤掉已选节点」的既有残留路径）
    if (this.selectedId !== null && !nodeById.has(this.selectedId)) this.selectedId = null;
    if (this.hoveredNodeId !== null && !nodeById.has(this.hoveredNodeId)) this.hoveredNodeId = null;

    const weightByPair = new Map<string, number>();
    if (trunk) {
      for (const l of trunk.links) {
        weightByPair.set(l.source < l.target ? `${l.source}${TRUNK_PAIR_SEP}${l.target}` : `${l.target}${TRUNK_PAIR_SEP}${l.source}`, l.weight);
      }
    }
    const simLinks: SimLink[] = dedupeEdges(edges, (k) => nodeById.has(k)).map((e) => ({
      source: nodeById.get(e.source)!,
      target: nodeById.get(e.target)!,
      trunkWeight: trunk
        ? weightByPair.get(e.source < e.target ? `${e.source}${TRUNK_PAIR_SEP}${e.target}` : `${e.target}${TRUNK_PAIR_SEP}${e.source}`) ?? 1
        : undefined,
    }));
    this.links = simLinks;

    this.recomputeAdjacency();
    this.recomputeCommunities();
    if (this.large) {
      // 场景首次落位用社区分区。仅在同一大图刷新时沿用现有节点位置。
      placeLargeGraph(this.nodes, this.adjacency, this.groups, this.forces, this.nodeScale);
      for (const node of this.nodes) {
        const old = prevNodes && prevNodes.size >= LARGE_GRAPH_NODES ? prevNodes.get(node.id) : null;
        if (old && !old.trunkCluster && old.x != null && old.y != null) {
          node.x = old.x;
          node.y = old.y;
        }
      }
    }

    this.rebuildRendering();
    this.bindLayout(preserveViewport, fitNow);

    if (trunk) {
      // trunk：几十对象同步 settle（毫秒级）+ 立即 fit——设计 §4.2「秒级收敛 + 单次取景」，
      // 不走全量的「首 fit + 1.5s refit」三段式（reframeAfterSettle 也不在此路径）。
      // preserveViewport（H2 刷新保态）：继承坐标微调后不 refit——视口永不因后台刷新重置
      const sim = this.sim;
      if (sim) {
        let ticks = 0;
        while (sim.alpha() > sim.alphaMin() && ticks++ < TRUNK_FORCE.settleTicks) sim.tick();
        sim.alpha(0);
        sim.stop();
      }
      if (!preserveViewport) this.fitView({ animate: false });
      this.hasFitFirstLayout = true;
      if (this.refitTimer) clearTimeout(this.refitTimer);
      return;
    }

    if (fitNow && this.sim && !this.large) {
      // 成员层的入场动画用最终布局取景。d3 的初始螺旋远小于散开后的范围。
      // 大簇限制同步迭代量；拖动时仍用原来的冷却速度。
      const ticks = Math.min(200, Math.max(40, Math.floor(24000 / nodes.length)));
      const decay = this.sim.alphaDecay();
      this.sim.alphaDecay(1 - Math.pow(this.sim.alphaMin(), 1 / ticks));
      this.preSettle(ticks);
      this.sim.alphaDecay(decay);
    }
    if (fitNow || this.large) {
      if (fitNow || !this.hasFitFirstLayout) this.fitView();
      this.hasFitFirstLayout = true;
      if (this.refitTimer) clearTimeout(this.refitTimer);
      return;
    }
    if (!this.hasFitFirstLayout) {
      this.fitView();
      this.hasFitFirstLayout = true;
      if (this.refitTimer) clearTimeout(this.refitTimer);
      this.refitTimer = setTimeout(() => {
        if (!this.hasUserInteracted && !this.destroyed) this.fitView({ animate: true });
      }, 1500);
    }
  }

  private layoutSettingsChanged(): void {
    if (!this.nodes.length) return;
    if (this.large) {
      placeLargeGraph(this.nodes, this.adjacency, this.groups, this.forces, this.nodeScale);
      this.geometryDirty = true;
      if (!this.hasUserInteracted) this.fitView();
    }
    this.bindLayout(this.hasUserInteracted);
  }

  /** 布局只属于当前知识库、节点顺序、连接和参数组合。异步回读期间可能
   *  已经换图、调参、搜索或开始拖动，旧请求不能覆盖后来的交互。 */
  private bindLayout(preserveViewport: boolean, fitNow = false): void {
    const revision = ++this.layoutRevision;
    const gesture = this.cameraGestureRevision;
    this.layout = null;
    this.layoutRestored = this.layoutMissing = false;
    if (!this.vaultId || !this.nodes.length || this.nodes.length > 131072) return;
    const trunk = this.trunkSceneRef;
    const recipe = JSON.stringify(['v1', trunk ? 'trunk' : this.large ? 'packed' : 'force', this.nodeScale,
      trunk ? trunk.clusters.map(c => c.memberIds) : this.forces, this.groups]);
    const layout = new LayoutStore(this.vaultId, layoutFingerprint(this.nodes, this.links, recipe));
    this.layout = layout;
    void layout.load(this.nodes.length).then(coords => {
      if (this.destroyed || revision !== this.layoutRevision || coords === undefined) return;
      if (coords === null) {
        this.layoutMissing = true;
        if (trunk || this.large || (this.sim && this.sim.alpha() <= this.sim.alphaMin())) layout.save(this.nodes);
        return;
      }
      if (fitNow && gesture !== this.cameraGestureRevision) return;
      this.sim?.stop().alpha(0);
      this.layoutRestored = true;
      this.nodes.forEach((node, i) => {
        node.x = coords[i * 2];
        node.y = coords[i * 2 + 1];
        node.vx = node.vy = 0;
      });
      this.geometryDirty = true;
      if (this.refitTimer) clearTimeout(this.refitTimer);
      const reframe = this.pendingReframe;
      this.pendingReframe = null;
      if (fitNow && this.transitionActive && this.viewportAnim) {
        // 更新第二段的终点，保留 onDone，避免直接 setTransform 中断过渡。
        const target = this.fitTransform();
        if (target) {
          this.fitScale = this.viewportAnim.toK = target.k;
          this.viewportAnim.toTx = target.tx;
          this.viewportAnim.toTy = target.ty;
        }
        return;
      }
      if (preserveViewport || this.transitionActive || (!fitNow && this.hasUserInteracted)) return;
      if (reframe) reframe();
      else this.fitView();
    });
  }

  resetPositions(): void {
    this.selectedId = null;
    this.hoveredNodeId = null;
    this.hasFitFirstLayout = false;
    this.selectionDirty = true; // #415 deferred minor 归位：清选中也要重画选中环（否则残影留到下一脏帧）
    // 只在紧随其后的那次 setData 生效（setData 读取后立刻复位）。
    // 防御性：当前切库会连图谱页一起卸载（引擎本该新建、无缓存），这行是「resetPositions
    // 的语义 = 上下文已换、别继承」的自洽保证——将来若图谱页改成跨库常驻，它就是唯一防线。
    this.inheritPositions = false;
    this.updateFocusAndRender();
  }

  /**
   * 注册「仿真收敛后再取景」：数据上下文已换（如局部图 ⇄ 全量图），旧视口无意义，
   * 故先清掉交互标记；布局稳定后执行 reframe（通常是一次动画取景，此时范围才正确）。
   * 期间用户若自己平移/缩放，收敛时放弃这次自动取景（让位给用户）。
   * 注意：布局收敛前节点坐标仍在变，早取景会落在错误位置——所以必须等收敛。
   */
  reframeAfterSettle(reframe: () => void): void {
    this.hasUserInteracted = false;
    if (this.large) {
      this.pendingReframe = null;
      return;
    }
    this.pendingReframe = reframe;
    if (this.refitTimer) {
      clearTimeout(this.refitTimer);
      this.refitTimer = null;
    }
  }

  /**
   * 同步跑完仿真并停表（小图 / 对照副格用）：布局一次到位，取景即可正确，省掉
   * 「先落位 → 收敛后再取景」的两段式过渡——副格随主格文档高频重锚定时后者很拖沓。
   * 顺带标记首屏已 fit 并清掉自动 refit 定时器，避免后续多余动画。
   */
  preSettle(maxTicks = 1000): void {
    const sim = this.sim;
    if (!sim) return;
    const min = sim.alphaMin();
    let ticks = 0;
    while (sim.alpha() > min && ticks++ < maxTicks) sim.tick();
    sim.alpha(0);
    sim.stop();
    this.hasFitFirstLayout = true;
    if (this.refitTimer) {
      clearTimeout(this.refitTimer);
      this.refitTimer = null;
    }
  }

  setForces(f: ForceParams): void {
    const changed = (Object.keys(f) as (keyof ForceParams)[]).some(key => this.forces[key] !== f[key]);
    this.forces = { ...f };
    // trunk 仿真用固定配方（设计 §4.2 评审 #6）：用户力参先存着，退回全量后的
    // rebuild（setData → rebuildRendering 读 this.forces）自然生效
    if (this.trunkMode || !changed) return;
    this.layoutSettingsChanged();
    if (this.large) return;
    const sim = this.sim;
    if (!sim) return;
    sim.force<ForceManyBody<SimNode>>('charge')?.strength(f.repelStrength);
    sim.force<ForceCenter<SimNode>>('center')?.strength(f.centerStrength);
    const link = sim.force<ForceLink<SimNode, SimLink>>('link');
    if (link) {
      link.distance(f.linkDistance);
      // 0 = d3 默认（按度数加权，hub 连线自动变软）；>0 = 手动覆盖
      link.strength(f.linkStrength > 0 ? f.linkStrength : defaultLinkStrength(this.adjacency));
    }
    // 不 restart —— 让布局自然收敛（Quartz 从不重新加热仿真）
  }

  setStyle(style: {
    theme?: ThemeColors; nodeScale?: number; edgeWidth?: number;
    colorBy?: ColorByMode; clusterColorBy?: ClusterColorMode;
  }): void {
    if (style.theme) {
      this.theme = style.theme;
      this.app.renderer.background.color = style.theme.bg;
      for (const label of this.labelsLayer.children) label.style.fill = style.theme.label;
      // P0-1 失效协议：redrawAllNodes 只重写节点 Graphics 上下文与 l.color，不触发
      // 渲染——空闲帧会停在旧配色，必须自己标脏（选中环边框色也换了）
      this.edgesDirty = true; // 边色随边重画生效
      this.selectionDirty = true;
      this.transformDirty = true; // 强制下一帧 render
    }
    const previousMode = this.colorMode;
    if (style.colorBy !== undefined) this.colorSettings.colorBy = style.colorBy;
    if (style.clusterColorBy !== undefined) this.colorSettings.clusterColorBy = style.clusterColorBy;
    if (previousMode !== this.colorMode) {
      this.recomputeCommunities();
      this.transformDirty = true;
    } else if (style.theme && (this.colorMode === 'community' || this.colorMode === 'cluster')) {
      this.recomputePalette();
    }
    if (style.edgeWidth !== undefined) {
      this.edgeWidth = style.edgeWidth;
      this.edgesDirty = true; // 边宽只在 redrawEdges 重画时生效
    }

    if (style.nodeScale !== undefined && this.nodeScale !== style.nodeScale) {
      this.nodeScale = style.nodeScale;
      for (const n of this.nodeById.values()) {
        n.radius = this.radiusOf({ linkCount: n.linkCount, dead: n.dead, trunkCluster: n.trunkCluster });
      }
      this.sim?.force<ForceCollide<SimNode>>('collide')?.radius(collideRadius);
      this.layoutSettingsChanged();
      this.geometryDirty = true; // 标签 y 偏移依赖 radius，几何要重写
    }
    this.redrawAllNodes();
  }

  private fitTransform() {
    if (this.nodes.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of this.nodes) {
      if (n.x == null || n.y == null) continue;
      // 枝干视图的簇和枢纽较大，单看圆心会把簇名挤进悬浮工具栏。
      const r = this.trunkMode ? nodeOuterRadius(n) : 0;
      minX = Math.min(minX, n.x - r);
      maxX = Math.max(maxX, n.x + r);
      minY = Math.min(minY, n.y - r);
      maxY = Math.max(maxY, n.y + r);
    }
    if (!isFinite(minX)) return;
    // 节点 stage-local 坐标 = sim + 画布中心偏移
    const cx = this.width / 2;
    const cy = this.height / 2;
    return computeFitTransform(
      { minX: minX + cx, maxX: maxX + cx, minY: minY + cy, maxY: maxY + cy },
      this.width,
      this.height,
      FIT_PADDING,
      this.large ? 0.01 : K_MIN,
      K_MAX,
    );
  }

  fitView(opts?: { animate?: boolean; durationMs?: number }): void {
    const target = this.fitTransform();
    if (!target) return;
    const { tx, ty, k } = target;
    this.fitScale = k;
    if (opts?.animate) {
      this.animateToViewport(tx, ty, k, opts.durationMs ?? 500);
    } else {
      this.setTransform(tx, ty, k);
    }
  }

  /** 把 simulation 坐标 (x, y) 移到屏幕中心（minimap 导航用）。
   *  过渡窗口（T3 守卫）：非 zoom 相机操作不得孤儿化在途场景过渡——no-op。 */
  centerOnGraphPoint(x: number, y: number, opts?: { animate?: boolean; durationMs?: number }): void {
    if (this.transitionActive) return;
    this.cameraGestureRevision++;
    this.hasUserInteracted = true;
    const k = this.currentTransform.k;
    const tx = this.width / 2 - (x + this.width / 2) * k;
    const ty = this.height / 2 - (y + this.height / 2) * k;
    if (opts?.animate) {
      this.animateToViewport(tx, ty, k, opts.durationMs ?? 250);
    } else {
      this.setTransform(tx, ty, k);
    }
  }

  /** 选中节点：置选中态 + 高亮关联（不动相机）。与 fitView 搭配用于「框全子图 + 高亮圆心」。 */
  selectNode(key: string): boolean {
    if (this.destroyed) return false;
    if (!this.nodeById.has(key)) return false;
    this.selectedId = key;
    this.selectionDirty = true;
    this.updateFocusAndRender();
    return true;
  }

  /** 定位并选中节点（搜索用）：平滑居中缩放。
   *  过渡窗口（T3 守卫）：在途场景过渡期间返回 false（不抢相机——否则杀掉在途 leg
   *  却不清标志，后续所有过渡被 transitionActive 吞掉）。 */
  focusNode(key: string, opts?: { targetK?: number; durationMs?: number }): boolean {
    if (this.destroyed) return false;
    if (this.transitionActive) return false;
    const node = this.nodeById.get(key);
    if (!node || node.x == null || node.y == null) return false;
    this.layoutRevision++; // 搜索已根据当前坐标定位，不让在途恢复移走目标。
    this.selectNode(key);
    const targetK = clamp(opts?.targetK ?? 1.5, K_MIN, K_MAX);
    const tx = this.width / 2 - (node.x + this.width / 2) * targetK;
    const ty = this.height / 2 - (node.y + this.height / 2) * targetK;
    this.animateToViewport(tx, ty, targetK, opts?.durationMs ?? 600);
    return true;
  }

  getSelectedKey(): string | null {
    return this.selectedId;
  }

  getLayoutState() {
    return { restored: this.layoutRestored, large: this.large, batched: !!this.edgeBatch,
      localDrag: !!this.springs, transitioning: this.transitionActive, revision: this.layoutRevision };
  }

  getViewport(): { tx: number; ty: number; k: number } {
    const t = this.currentTransform;
    return { tx: t.x, ty: t.y, k: t.k };
  }

  /** 调试用：仿真运行态（alpha / alphaTarget / velocityDecay / 是否正在拖拽全流动）。 */
  getSimState(): { alpha: number; alphaTarget: number; velocityDecay: number; dragging: boolean } {
    const sim = this.sim;
    return {
      alpha: sim ? sim.alpha() : 0,
      alphaTarget: sim ? sim.alphaTarget() : 0,
      velocityDecay: sim ? sim.velocityDecay() : 0,
      dragging: this.dragging,
    };
  }

  /** e2e/探针观测口：当前可见标签数（统一 LOD 规则的防汤断言用） */
  getVisibleLabelCount(): number {
    let count = 0;
    for (const rd of this.previousLabels) {
      if (rd.label?.visible) count++;
    }
    return count;
  }

  /** e2e 观测口：当前边总数（聚合边在场性的回归断言用） */
  getLinkCount(): number {
    return this.links.length;
  }

  /** Minimap / e2e 快照：节点位置 + 视口（simulation 坐标） */
  getSnapshot(): GraphSnapshot | null {
    if (this.nodes.length === 0) return null;
    const t = this.currentTransform;
    // P0-3：数组原地复用——长度一致就按索引改写既有元素（消费方 Minimap 同步读、不持引用，
    // 原地改写安全）；换图（setData）必然长度变化走重建。大库省掉每次 6500+ 对象分配。
    if (this.snapshotBuf.length !== this.nodes.length) {
      this.snapshotBuf = this.nodes.map((n) => ({ key: n.id, x: n.x ?? 0, y: n.y ?? 0 }));
    } else {
      for (let i = 0; i < this.nodes.length; i++) {
        const b = this.snapshotBuf[i]!;
        const n = this.nodes[i]!;
        b.key = n.id;
        b.x = n.x ?? 0;
        b.y = n.y ?? 0;
      }
    }
    return {
      nodes: this.snapshotBuf,
      view: {
        x: (0 - t.x) / t.k - this.width / 2,
        y: (0 - t.y) / t.k - this.height / 2,
        w: this.width / t.k,
        h: this.height / t.k,
      },
    };
  }

  /**
   * 把当前图谱渲染成一张位图（整图、已按主题铺底），交给调用方去排版。
   * 无可导出内容时返回 null。
   *
   * 引擎只产出「图」；标题卡、图例、署名由 exportCard.ts 合成 —— 那些是版式，
   * 不该跟 Pixi 生命周期纠缠，也才能在 node:test 里覆盖。
   *
   * 三个决定实现形状的事实：
   *  1. **导出的是整张图，不是用户当前取景框** —— 分享出去是给人看懂的，框外的
   *     东西对方补不回来。所以先 fitView 把整图收进视口，再据此取景。
   *  2. **`extract` 的 frame 是 world 空间的**（见 exportImage.ts 头注）：取景矩形
   *     按 world 单位算并夹在可见区域内，倍率按 frame 长边定，与当前缩放 k 无关。
   *  3. **不往 stage 里加任何东西** —— 不碰实时场景，就不会闪、无需清理；
   *     导出结束（含失败）视口一律还原成用户眼前那一帧。
   *
   * 背景必须显式传 clearColor：`extract` 的默认清屏色是**全透明**（不是 app 的
   * background）。透明底在多数看图器与发布平台上会被合成到白底上——深色主题的
   * 浅色标签会直接消失。
   */
  captureImage(): HTMLCanvasElement | null {
    if (this.destroyed || this.nodes.length === 0) return null;
    // 隐藏的 pane 尺寸为 0，取景会退化成空矩形
    if (!(this.width > 0) || !(this.height > 0)) return null;
    // 过渡窗口（T3 守卫）：在途场景过渡期间不出图（fitView 会孤儿化过渡相机）
    if (this.transitionActive) return null;

    const prev = this.getViewport();
    let frame: Bounds | null = null;
    let resolution = 1;
    try {
      this.fitView({ animate: false });
      const viewport = viewportWorldRect(this.getViewport(), { w: this.width, h: this.height });
      const bounds = this.stage.getLocalBounds();
      frame = computeExportRect(
        { x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height },
        viewport,
        EXPORT_MARGIN_SCREEN / this.currentTransform.k,
      );
      if (frame) {
        resolution = resolveExportScale(Math.max(frame.w, frame.h), { target: EXPORT_TARGET_LONG_EDGE });
      }
    } finally {
      this.setTransform(prev.tx, prev.ty, prev.k);
    }
    if (!frame) return null;

    // WebGL 画布默认 preserveDrawingBuffer:false，canvas.toDataURL 只会得到空白；
    // 必须走 Pixi 的 render-to-texture（extract）重渲染一遍。
    return this.app.renderer.extract.canvas({
      target: this.stage,
      frame: new Rectangle(frame.x, frame.y, frame.w, frame.h),
      resolution,
      antialias: true,
      clearColor: this.theme.bg,
    }) as unknown as HTMLCanvasElement;
  }

  /**
   * 订阅渲染事件：每帧 render 后同步触发。回调内只读，禁止写引擎（防同帧重入）。
   */
  subscribeRender(listener: () => void): () => void {
    this.renderListeners.add(listener);
    return () => {
      this.renderListeners.delete(listener);
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.refitTimer) clearTimeout(this.refitTimer);
    if (this.hoverLingerTimer) clearTimeout(this.hoverLingerTimer);
    if (this.trunkClickDefer) clearTimeout(this.trunkClickDefer);
    if (this.swapShotTimer) clearTimeout(this.swapShotTimer);
    this.swapPrefetchedShot = null;
    this.pendingReframe = null;
    this.cancelTransition();
    this.tweens.forEach((t) => t.stop());
    this.tweens.clear();
    this.renderListeners.clear();
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.rafId);
    this.clearWheelGesture();
    this.canvas?.removeEventListener('pointermove', this.onLargePointer);
    this.canvas?.removeEventListener('pointerleave', this.onLargeLeave);
    this.canvas?.removeEventListener('wheel', this.onLevelWheel, true);
    this.canvas?.removeEventListener('dblclick', this.onDoubleClick);
    this.canvas?.removeEventListener('click', this.onCanvasClick);
    this.layout = null;
    this.springs = null;
    this.edgeBatch?.destroy();
    this.edgeBatch = null;
    this.sim?.stop();
    if (this.app) {
      // 步骤断开 + 各自吞错：销毁是终态操作，任何一步失败都只记日志——异常逃逸出 React
      // effect cleanup 会卸载整棵树（v0.3.56 线上全局白屏）。
      // 注意不要在用户侧销毁 Text 的托管纹理（{texture:true} 等）：v8 文本纹理由
      // CanvasTextPipe 引用计数管理，用户侧触碰会扰乱计数，令 app.destroy 内部的
      // GC 清扫在纹理池上抛 returnTexture TypeError（日志可见，纯上游缺陷）。
      // 这里只把标签从舞台摘除（Container 级），纹理交给管道自己的销毁清扫。
      try {
        this.labelsLayer.removeChildren().forEach((c) => c.destroy({ children: true }));
        this.nodeRenderData = [];
        this.rankedLabels = [];
        this.orderedLabels = [];
        this.previousLabels = [];
        this.swapFadeOverlay?.remove(); // 飞行中的换景溶解层随引擎销毁撤场（timeout 兜底双保险）
        this.swapFadeOverlay = null;
      } catch (err) {
        console.warn('[graph] engine destroy: label cleanup failed', err);
      }
      try {
        this.app.destroy(true, { children: true });
        this.dotTexture?.destroy(true);
      } catch (err) {
        console.warn('[graph] engine destroy: app destroy failed', err);
      }
    }
  }

  // ── Internals: 布局 / 渲染 ──

  private recomputeAdjacency(): void {
    const adjacency = new Map<string, Set<string>>();
    for (const n of this.nodes) adjacency.set(n.id, new Set());
    for (const l of this.links) {
      const s = l.source as SimNode;
      const t = l.target as SimNode;
      adjacency.get(s.id)!.add(t.id);
      adjacency.get(t.id)!.add(s.id);
    }
    this.adjacency = adjacency;
  }

  /** 节点渲染对象工厂（rebuildRendering 与展开增量注入共用）：gfx + 指针事件 + 高分辨率标签。 */
  private makeNodeRenderData(n: SimNode): NodeRenderData {
    if (this.large) {
      // All dots share one alpha mask. Sprite tint and scale stay batchable.
      if (!this.dotTexture) {
        const dot = new Graphics().circle(32, 32, 32).fill(0xffffff);
        this.dotTexture = this.app.renderer.generateTexture({ target: dot, resolution: 1 });
        dot.destroy();
      }
      const gfx = new Sprite({ texture: this.dotTexture, anchor: 0.5, eventMode: 'none' });
      gfx.tint = this.colorOfNode(n);
      gfx.scale.set(n.radius / 32);
      this.nodesLayer.addChild(gfx);
      return { key: n.id, degree: this.adjacency.get(n.id)?.size ?? 0, simulationData: n,
        gfx, labelW: 0, labelH: 0, alpha: 1, active: false };
    }
    // 带外环的主题簇可进入，实心笔记可打开。
    const isCluster = !!n.trunkCluster;
    const gfx = new Graphics({
      interactive: true,
      eventMode: 'static',
      // 簇团 = 可展开（zoom-in 光标提示），成员/hub = 可打开（pointer）——H2 验收 A1：
      // 区分度不够时容易误点成员跳走文档
      cursor: isCluster ? 'zoom-in' : 'pointer',
    });
    this.drawBlobGraphics(gfx, n);
    gfx.on('pointerover', () => {
      this.onNodePointerOver(n.id);
      // trunk blob hover（进入式导航 T2）：屏幕坐标卡锚点用；非 trunk 模式（成员层全量图）不触发
      if (isCluster && this.trunkMode && n.x != null && n.y != null) {
        const t = this.currentTransform;
        this.callbacks.onClusterHover?.({
          clusterId: n.id,
          sx: (n.x + this.width / 2) * t.k + t.x,
          sy: (n.y + this.height / 2) * t.k + t.y,
          r: n.radius,
        });
      }
    });
    gfx.on('pointerleave', () => {
      this.onNodePointerLeave(n.id);
      // 与 onHoverChange 通道互不干扰：离场立即回调 null，不等 150ms 迟滞定时器
      if (isCluster) this.callbacks.onClusterHover?.(null);
    });
    this.nodesLayer.addChild(gfx);

    return {
      key: n.id,
      degree: this.adjacency.get(n.id)?.size ?? 0,
      forceShow: isCluster,
      simulationData: n,
      gfx,
      labelW: 0,
      labelH: 0,
      alpha: 1,
      active: false,
    };
  }

  /** 只为进入标签预算的节点构造并测量 Pixi Text，后续帧复用。 */
  private ensureLabel(rd: NodeRenderData): Text {
    if (rd.label) return rd.label;
    const label = new Text({
      interactive: false,
      eventMode: 'none',
      text: rd.simulationData.text,
      visible: false,
      zIndex: rd.simulationData.index, // 延迟创建也保持原节点绘制顺序
      anchor: { x: 0.5, y: 1 }, // 底边中点对齐 position；position 每帧设在节点上方（屏幕间距）
      style: {
        fontSize: LABEL_FONT_SIZE,
        fill: this.theme.label,
        fontFamily: LABEL_FONT,
      },
      // 高分辨率栅格化：缩放时文字不糊（Quartz 同款，关键）
      resolution: window.devicePixelRatio * 4,
    });
    this.labelsLayer.addChild(label);
    rd.label = label;
    rd.labelW = label.width;
    rd.labelH = label.height;
    return label;
  }

  /**
   * 社区归属与跨社区边聚合（仅在主动开启或数据集变化时执行）：
   * - 枝干与子簇直接按当前层的簇和聚合边配色，叶子簇内不再分组；
   * - 全量图和局部图优先复用后端 `this.groups`，无后端分组时再跑前端轻量 Louvain；
   * - 未分组和不足 3 篇的小组显示为中性灰，避免在一张图里混用两套颜色含义；
   * - 缓存社区级节点映射与聚合边权重，主题切换时仅需调用 `recomputePalette()`。
   */
  private recomputeCommunities(): void {
    if (this.colorMode === 'cluster' && this.trunkSceneRef) {
      // 仅给同层主题簇分配颜色。实心笔记没有排名，配色算法会忽略它们的连线。
      const ranked = [...this.trunkSceneRef.clusters].sort((a, b) => b.size - a.size || a.id.localeCompare(b.id));
      this.cachedCommRanks = new Map(ranked.map((c, rank) => [c.id, rank]));
      this.cachedCommEdges = this.trunkSceneRef.links;
      this.recomputePalette();
      return;
    }
    if (this.colorMode !== 'community') {
      this.cachedCommRanks.clear();
      this.cachedCommEdges = [];
      this.communityPaletteIdx.clear();
      return;
    }

    const commMap = new Map<string, number>();
    if (this.groups.length > 0) {
      const sortedGroups = this.groups
        .map(members => members.filter(id => this.nodeById.has(id) && !this.nodeById.get(id)?.dead))
        .sort((a, b) => b.length - a.length);
      sortedGroups.forEach((members, rank) => {
        if (members.length < MIN_COMMUNITY_SIZE) return;
        for (const id of members) commMap.set(id, rank);
      });
    } else if (this.nodes.length > 0 && this.nodes.length < LARGE_GRAPH_NODES) {
      // 仅在无后端 groups 且规模低于 LARGE_GRAPH_NODES 时跑前端轻量 Louvain；
      // 大图无后端分组时保持未分组，避免主线程卡顿。
      const raw = louvainCommunities(
        this.nodes.filter(n => !n.dead).map(n => n.id),
        this.links.filter(l => !l.source.dead && !l.target.dead).map(l => ({ source: l.source.id, target: l.target.id })),
      );
      const sizes = new Map<number, number>();
      for (const c of raw.values()) sizes.set(c, (sizes.get(c) ?? 0) + 1);
      for (const [id, c] of raw) {
        if ((sizes.get(c) ?? 0) >= MIN_COMMUNITY_SIZE) commMap.set(id, c);
      }
    }

    const ranks = new Map<string, number>();
    for (const n of this.nodes) {
      const c = commMap.get(n.id) ?? -1;
      n.community = c;
      if (c >= 0) ranks.set(String(c), c);
    }

    const pairWeights = new Map<string, { source: string; target: string; weight: number }>();
    for (const l of this.links) {
      const a = commMap.get(l.source.id) ?? -1;
      const b = commMap.get(l.target.id) ?? -1;
      if (a < 0 || b < 0 || a === b) continue;
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = `${lo}:${hi}`;
      const existing = pairWeights.get(key);
      if (existing) existing.weight++;
      else pairWeights.set(key, { source: String(lo), target: String(hi), weight: 1 });
    }

    this.cachedCommRanks = ranks;
    this.cachedCommEdges = [...pairWeights.values()];
    this.recomputePalette();
  }

  /** 主题切换只更新社区色，复用当前数据的分组与连接权重。 */
  private recomputePalette(): void {
    const palette = this.theme.communityPalette;
    this.communityPaletteIdx = assignCommunityColors(this.cachedCommRanks, this.cachedCommEdges, palette);
  }

  private colorOfNode(n: SimNode): string {
    if (n.trunkCluster) {
      const idx = this.communityPaletteIdx.get(this.cachedCommRanks.get(n.id) ?? -1);
      return idx === undefined ? this.theme.clusterFill : this.theme.communityPalette[idx];
    }
    if (n.dead) return this.theme.deadNode;
    if (this.colorMode === 'community') {
      const idx = this.communityPaletteIdx.get(n.community ?? -1);
      return idx === undefined ? this.theme.node : this.theme.communityPalette[idx];
    }
    return nodeColorFor(n.nodeType, n.linkCount, this.theme);
  }

  private drawBlobGraphics(gfx: Graphics, n: SimNode): void {
    const isCluster = !!n.trunkCluster;
    const color = this.colorOfNode(n);
    // 节点大小可实时调整，命中区域需和当前半径一起更新。
    gfx.hitArea = new Circle(0, 0, Math.max(n.radius + 6, nodeOuterRadius(n)));
    gfx.circle(0, 0, n.radius).fill({ color });
    if (isCluster) gfx.stroke({ width: 2.5, color: this.theme.edge });
    if (!isCluster) return;
    // 环的子簇数据源是 trunkSceneRef（setTrunkData 在 buildAndRender 前已赋值，顺序即正确）。
    // 环带语法（真机验收 round 5）：**在场 = 可进入的容器**，连续 vs 分段 = 有无内部结构——
    // 统一的外环区分主题簇与实心笔记，连续环与分段环区分有无子簇。宽度走 trunkRingWidth
    // （round 6）：随簇半径成比例、夹 4~8——小簇光环减负、巨簇环带不无限变粗。
    const cluster = findClusterDeep(this.trunkSceneRef?.clusters ?? [], n.id);
    const ringColor = this.colorMode === 'cluster' ? color : this.theme.clusterRing;
    const band = trunkRingWidth(n.radius);
    if (!cluster?.children?.length) {
      // 叶子簇：连续环带（stroke 中心 = 内缘 + band/2，宽 band）
      gfx
        .circle(0, 0, n.radius + RING_GAP + band / 2)
        .stroke({ width: band, color: ringColor, alpha: 0.85 });
      return;
    }
    const innerR = n.radius + RING_GAP;
    const outerR = innerR + band;
    for (const seg of segmentRingAngles(cluster.children.map((c) => c.size))) {
      gfx
        .moveTo(Math.cos(seg.start) * outerR, Math.sin(seg.start) * outerR)
        .arc(0, 0, outerR, seg.start, seg.end)
        .lineTo(Math.cos(seg.end) * innerR, Math.sin(seg.end) * innerR)
        .arc(0, 0, innerR, seg.end, seg.start, true)
        .closePath()
        .fill({ color: ringColor, alpha: 0.85 });
    }
  }

  /** 边渲染数据工厂：trunk 聚合边/spoke 宽 ∝ log2(weight) + 透明度按 weight 分级
   *  （验收反馈：40+ 簇形态下弱边全实线画 → 凌乱遮挡），全量边恒 1×edgeWidth。 */
  private makeLinkRenderData(l: SimLink): LinkRenderData {
    return {
      simulationData: l,
      color: this.theme.edge,
      alpha: l.trunkWeight !== undefined ? trunkEdgeAlpha(l.trunkWeight) : 1,
      active: false,
      widthMult: l.trunkWeight !== undefined ? trunkEdgeWidth(l.trunkWeight) : 1,
    };
  }

  /** Obsidian 视觉权重：半径 2 倍于 Quartz 式配方，fit 缩放(~0.3)下叶子≈4px、hub≈20px；
   *  trunk 簇团走 blob 公式（4+√size，设计 §4.2 半径 ∝ √成员数） */
  private radiusOf(n: { linkCount: number; dead?: boolean; trunkCluster?: { size: number } }): number {
    if (n.trunkCluster) return trunkBlobRadius(n.trunkCluster.size) * this.nodeScale;
    if (n.dead) return 3 * this.nodeScale;
    return (2 + Math.sqrt(n.linkCount)) * 2 * this.nodeScale;
  }


  private rebuildRendering(): void {
    this.sim?.stop();
    this.edgeBatch?.destroy();
    this.edgeBatch = null;
    this.nodesLayer.interactiveChildren = !this.large;
    this.zoomBehavior.scaleExtent([this.large ? 0.01 : K_MIN, K_MAX]);
    this.canvas.style.cursor = '';
    this.previousLabels = [];
    this.geometryDirty = true; // 重建即全量重画：显示对象全换新，消费过的脏标记不可信
    this.nodeRenderData = [];
    this.linkRenderData = [];
    this.tweens.forEach((t) => t.stop());
    this.tweens.clear();

    this.nodesLayer.removeChildren().forEach((c) => c.destroy());
    this.labelsLayer.removeChildren().forEach((c) => c.destroy());
    this.linkLayer.removeChildren().forEach((c) => c.destroy());
    this.selectionGfx = new Graphics();
    this.nodesLayer.addChild(this.selectionGfx);

    // trunk 用固定配方（TRUNK_FORCE），全量沿用用户 this.forces——两套语义互不污染
    const f = this.trunkMode ? TRUNK_FORCE : this.forces;
    const sim = forceSimulation<SimNode>(this.nodes);
    if (this.large) {
      // The packed layout is already stable. Dragging uses a bounded neighbourhood.
      sim.stop().alpha(0);
    } else sim.force('charge', forceManyBody<SimNode>().strength(f.repelStrength).distanceMin(DISTANCE_MIN))
      .force('center', forceCenter<SimNode>(0, 0).strength(f.centerStrength))
      .force(
        'link',
        forceLink<SimNode, SimLink>(this.links)
          .id((d) => d.id)
          .distance(f.linkDistance)
          .strength(f.linkStrength > 0 ? f.linkStrength : defaultLinkStrength(this.adjacency)),
      )
      .force('x', forceX<SimNode>(0).strength(CONTAIN_STRENGTH))
      .force('y', forceY<SimNode>(0).strength(CONTAIN_STRENGTH))
      .force('collide', forceCollide<SimNode>().radius(collideRadius).iterations(COLLIDE_ITERATIONS));
    // H3 播种精修档：种子覆盖率 × 配方完好性决定起跑温度（seedPolicy 三档）。
    // 全量种子+默认配方+nodeScale=1 → α=0.1 低温（出生定形）；部分 → 0.3；
    // 改过力参/nodeScale≠1/无种子 → 现状 α=1。trunk 用 TRUNK_FORCE 固定配方，不吃种子。
    if (!this.trunkMode && !this.large) {
      let seedCount = 0;
      if (this.pendingSeed) for (const n of this.nodes) if (this.pendingSeed.has(n.id)) seedCount++;
      const policy = planSeedRefine({
        seedCount,
        nodeCount: this.nodes.length,
        forces: this.forces,
        nodeScale: this.nodeScale,
      });
      sim.alpha(policy.alpha).alphaDecay(policy.alphaDecay);
    }
    // 仿真收敛后布局范围才稳定 —— 若用户未交互过，重新 fit 一次，
    // 避免「早期小范围 fit 的缩放」看「后期大范围布局」导致放大叠团的错觉。
    // 若宿主注册了 pendingReframe（scope 切换：局部图 ⇄ 全量图），优先执行它
    // （file-scope 要的是「圆心居中放大」而非 fit，目标不同）。
    sim.on('end', () => {
      if (this.destroyed) return;
      if (this.layoutMissing) this.layout?.save(this.nodes);
      const pending = this.pendingReframe;
      this.pendingReframe = null;
      if (pending) {
        if (!this.hasUserInteracted) pending();
        return;
      }
      if (!this.hasUserInteracted) this.fitView({ animate: true });
    });
    this.sim = sim;
    // P0-1：任何 sim tick 都意味着几何在动（内部计时器与 preSettle 手动 tick 都会触发）
    sim.on('tick', () => {
      this.geometryDirty = true;
    });

    for (const n of this.nodes) {
      this.nodeRenderData.push(this.makeNodeRenderData(n));
    }
    this.rankedLabels = rankLabels(this.nodeRenderData);

    // P0-2：边几何状态留在 linkRenderData，绘制统一收进单个 edgesGfx（redrawEdges）。
    // 旧版每边一个 Graphics：23k 边 = 23k 显示对象每帧各自 clear+重画，实测占帧预算 ~86%。
    // trunk 聚合边宽 ∝ log2(weight)（trunkEdgeWidth），全量边恒 1×edgeWidth。
    if (this.large && this.links.length) {
      this.edgeBatch = new EdgeBatch(this.links);
      this.linkLayer.addChild(this.edgeBatch.mesh);
    } else {
      for (const l of this.links) this.linkRenderData.push(this.makeLinkRenderData(l));
    }
    this.edgesGfx = new Graphics({ interactive: false, eventMode: 'none' });
    this.linkLayer.addChild(this.edgesGfx);
    this.redrawEdges();

    this.updateFocusAndRender();
  }

  private redrawAllNodes(): void {
    for (const n of this.nodeRenderData) {
      if (n.gfx instanceof Sprite) {
        n.gfx.tint = this.colorOfNode(n.simulationData);
        continue;
      }
      n.gfx.clear();
      this.drawBlobGraphics(n.gfx, n.simulationData);
    }
    for (const l of this.linkRenderData) {
      l.color = this.theme.edge;
    }
    if (this.large) this.renderNodesTween();
  }

  /** 全部边重画进单个 Graphics。两遍扫描替代 per-link zIndex：active 边最后画 = 置顶。 */
  private redrawEdges(moved?: Iterable<string>): void {
    this.edgesGfx.clear();
    const cx = this.width / 2;
    const cy = this.height / 2;
    if (this.edgeBatch) {
      const focus = this.focusId;
      this.edgeBatch.update(cx, cy, this.edgeWidth, this.theme.edge, !!focus, moved);
      // Keep the highlighted neighbours above the static mesh.
      if (focus) {
        for (const i of this.edgeBatch.focused(focus)) {
          const l = this.links[i];
          const a = l.source as SimNode, b = l.target as SimNode;
          this.edgesGfx.moveTo(a.x! + cx, a.y! + cy).lineTo(b.x! + cx, b.y! + cy);
        }
        this.edgesGfx.stroke({ color: this.theme.edgeHover, width: this.edgeWidth });
      }
      return;
    }
    // 两遍循环（inactive 先、active 后），零 per-edge 分配：不许 [...linkRenderData].sort()（收敛期每帧调用）
    for (const pass of [false, true] as const) {
      for (const l of this.linkRenderData) {
        if (l.active !== pass) continue;
        const d = l.simulationData;
        const s = d.source as SimNode;
        const t = d.target as SimNode;
        if (s.x == null || s.y == null || t.x == null || t.y == null) continue;
        this.edgesGfx
          .moveTo(s.x + cx, s.y + cy)
          .lineTo(t.x + cx, t.y + cy)
          .stroke({ alpha: l.alpha, width: l.widthMult * this.edgeWidth, color: l.color });
      }
    }
  }

  // ── hover / 焦点 ──

  private onNodePointerOver(id: string): void {
    if (this.dragging) return;
    if (this.hoverLingerTimer) {
      clearTimeout(this.hoverLingerTimer);
      this.hoverLingerTimer = null;
    }
    this.hoveredNodeId = id;
    this.callbacks.onHoverChange?.(id);
    this.updateFocusAndRender();
  }

  private onNodePointerLeave(_id: string): void {
    if (this.dragging) return;
    // 150ms 迟滞：快速跨过多个节点时不闪烁；期间重新进入（over）则取消。
    if (this.hoverLingerTimer) clearTimeout(this.hoverLingerTimer);
    this.hoverLingerTimer = setTimeout(() => {
      this.hoveredNodeId = null;
      this.callbacks.onHoverChange?.(null);
      this.updateFocusAndRender();
      this.hoverLingerTimer = null;
    }, HOVER_LINGER_MS);
  }

  /** 当前焦点：hover 优先于搜索选中 —— hover 永远即时高亮指针下的节点 */
  private get focusId(): string | null {
    return this.hoveredNodeId ?? this.selectedId;
  }

  /** 重算焦点邻居 + 各元素 active 标记 */
  private updateFocus(): void {
    const focusId = this.focusId;
    const neighbours = new Set<string>();
    if (focusId) {
      neighbours.add(focusId);
      const adj = this.adjacency.get(focusId);
      if (adj) for (const id of adj) neighbours.add(id);
    }
    this.orderedLabels = prioritizeLabels(this.rankedLabels, {
      hoveredKey: this.hoveredNodeId, neighbourKeys: neighbours,
    });
    for (const n of this.nodeRenderData) {
      n.active = neighbours.has(n.simulationData.id);
    }
    if (this.large) return;
    for (const l of this.linkRenderData) {
      const s = l.simulationData.source as SimNode;
      const t = l.simulationData.target as SimNode;
      l.active = s.id === focusId || t.id === focusId;
    }
  }

  private updateFocusAndRender(): void {
    this.updateFocus();
    this.renderNodesTween();
    this.renderLinksTween();
    this.syncLabels();
  }

  // ── tween 渲染（Quartz 同款）──

  private renderNodesTween(): void {
    this.tweens.get('hover')?.stop();
    this.tweenUntil = performance.now() + 250; // 200ms tween + 余量：期间帧必须照常上屏
    const group = new Group();
    const focusId = this.focusId;
    const isSelected = focusId !== null && focusId === this.selectedId;
    const dim = isSelected ? FADE_ALPHA_SELECTED : FADE_ALPHA_HOVER;
    for (const n of this.nodeRenderData) {
      const id = n.simulationData.id;
      const active = focusId !== null && n.active;
      const alpha = focusId === null ? 1 : active ? 1 : dim;
      // 两档淡化：focus 放大（hover 1.2× / 选中 1.4×）；关联 hover 微缩 0.85；
      // 非关联按档位缩小（hover 75% / 选中 60%）。alpha + scale 一并 tween。
      let targetScale = 1;
      if (focusId !== null) {
        if (id === focusId) targetScale = isSelected ? SELECTED_NODE_SCALE : HOVER_NODE_SCALE;
        else if (active) targetScale = isSelected ? 1 : HOVER_ACTIVE_SCALE;
        else targetScale = 1 - (isSelected ? FOCUS_DIM_SIZE_RATIO : HOVER_DIM_SIZE_RATIO);
      }
      if (n.gfx instanceof Sprite) {
        n.gfx.alpha = alpha;
        n.gfx.scale.set(n.simulationData.radius * targetScale / 32);
        continue;
      }
      const holder = { a: n.gfx.alpha, s: n.gfx.scale.x };
      group.add(
        new Tween(holder)
          .to({ a: alpha, s: targetScale }, 200)
          .onUpdate(() => {
            n.gfx.alpha = holder.a;
            n.gfx.scale.set(holder.s, holder.s);
          }),
      );
    }
    group.getAll().forEach((tw) => tw.start());
    this.tweens.set('hover', makeTweenNode(group));
  }

  private renderLinksTween(): void {
    if (this.large) {
      this.edgesDirty = true;
      return;
    }
    this.tweens.get('link')?.stop();
    this.tweenUntil = performance.now() + 250; // 200ms tween + 余量：期间帧必须照常上屏
    const group = new Group();
    const focusId = this.focusId;
    this.edgesDirty = true; // color 即时切换，下一帧边必须重画
    for (const l of this.linkRenderData) {
      const alpha = focusId === null ? 1 : l.active ? 1 : 0.2;
      l.color = l.active ? this.theme.edgeHover : this.theme.edge;
      // 高亮边置顶改由 redrawEdges 的绘制顺序保证（active 最后画）；alpha 仍 200ms tween
      group.add(
        new Tween<LinkRenderData>(l)
          .to({ alpha }, 200)
          .onUpdate(() => {
            this.edgesDirty = true; // alpha 逐帧变：tween 存活期内每帧重画边
          }),
      );
    }
    group.getAll().forEach((tw) => tw.start());
    this.tweens.set('link', makeTweenNode(group));
  }

  /**
   * 标签显隐 + Obsidian 式去重：同一时刻可见标签互不重叠，且随缩放渐进显隐。
   *
   * 标签恒定屏幕尺寸（scale = 1/k），因此 stage-local 包围盒 = 屏幕尺寸 / k：
   * 放大时盒变小 → 更多标签放得下 → 渐进显示；缩小时反之。这正是 Obsidian
   * 「远看只有 hub 有文字、放大后文字逐个浮现」的行为。
   *
   * H2 统一 LOD 规则（labelLod.ts，设计 §4.3）：候选 = 屏内 ∩ 屏幕直径 ≥ 8px
   * （hovered 无条件、trunk blob 豁免），同屏上限 60、cap 内 1-hop 关联享优先——
   * 替代旧的「焦点邻域全显 + 度数预算池」双轨（hover 时邻居无条件显名正是大库
   * 「文字干扰」的根）。贪心碰撞检测照旧：焦点/blob 钉住必放，普通标签避让。
   */
  private syncLabels(): void {
    const focusId = this.focusId;
    const dim = focusId !== null && focusId === this.selectedId ? FADE_ALPHA_SELECTED : FADE_ALPHA_HOVER;
    const k = this.currentTransform.k;
    const cx = this.width / 2;
    const cy = this.height / 2;

    for (const rd of this.previousLabels) rd.label!.visible = false;
    if (this.motionMode) return;

    const t = this.currentTransform;
    const view = {
      x: (0 - t.x) / t.k - this.width / 2,
      y: (0 - t.y) / t.k - this.height / 2,
      w: this.width / t.k,
      h: this.height / t.k,
    };
    const selected = selectRankedLabels(this.orderedLabels, {
      view, k, hoveredKey: this.hoveredNodeId,
      minScreenDiameter: LABEL_MIN_SCREEN_DIAMETER,
      maxOnScreen: LABEL_MAX_ONSCREEN,
    }, rd => rd.simulationData);
    this.previousLabels = selected;

    // 只同步预算内标签的位置与缩放。镜头单独缩放时也须维持固定的屏幕间距。
    const boxes = selected.map((rd) => {
      const d = rd.simulationData;
      const label = this.ensureLabel(rd);
      label.scale.set(1 / k, 1 / k);
      const lx = d.x! + cx;
      // 簇名从外环的上缘算起。环宽随节点缩放，文字间距始终用屏幕像素。
      const top = d.y! + cy - nodeOuterRadius(d) - LABEL_GAP_SCREEN / k;
      label.position.set(lx, top);
      const w = rd.labelW / k;
      const h = rd.labelH / k;
      const pad = LABEL_PAD / k;
      return {
        x0: lx - w / 2 - pad,
        x1: lx + w / 2 + pad,
        y0: top - h - pad,
        y1: top + pad,
      };
    });
    // 钉住必放：1-hop 焦点标签（hover/选中语境下的关键信息）+ trunk blob（簇名）
    const pinned = selected.map(rd => rd.active || !!rd.forceShow);
    const visible = greedyLabelLayout(boxes, pinned);
    selected.forEach((rd, i) => {
      rd.label!.visible = visible[i]!;
      rd.label!.alpha = focusId !== null && !rd.active ? dim : 1;
    });
  }

  private syncSelectionRing(): void {
    const node = this.selectedId ? this.nodeById.get(this.selectedId) : null;
    const cx = this.width / 2;
    const cy = this.height / 2;
    this.selectionGfx.clear();
    if (node && node.x != null && node.y != null) {
      this.selectionGfx
        .circle(node.x + cx, node.y + cy, node.radius + 2)
        .stroke({ width: 2, color: this.theme.selectedBorder });
    }
  }

  // ── 视口变换 ──

  private setTransform(tx: number, ty: number, k: number): void {
    this.viewportAnim = null;
    const t = zoomIdentity.translate(tx, ty).scale(k);
    this.applyTransform(t);
    this.syncD3Transform(t);
  }

  private applyTransform(t: ZoomTransform): void {
    this.transformDirty = true; // zoom/pan/fit/视口动画共用入口：标签+minimap+选中环要跟
    this.currentTransform = t;
    this.stage.scale.set(t.k, t.k);
    this.stage.position.set(t.x, t.y);
    this.syncLabels();
    this.syncSelectionRing();
  }

  /** 静默同步 d3-zoom 内部状态（不触发用户手势副作用） */
  private syncD3Transform(t: ZoomTransform): void {
    this.suppressZoom = true;
    this.zoomBehavior.transform(select(this.canvas), t);
    this.suppressZoom = false;
  }

  private animateToViewport(
    tx: number,
    ty: number,
    k: number,
    durationMs = 500,
    opts?: { clampK?: boolean },
  ): void {
    // clampK=false：进入过渡的 kEnd 远超 K_MAX（瞬时相机位，用户手势仍受 d3-zoom scaleExtent 约束）
    const kClamped = opts?.clampK === false ? k : clamp(k, this.large ? 0.01 : K_MIN, K_MAX);
    if (durationMs <= 0) {
      this.setTransform(tx, ty, kClamped);
      return;
    }
    this.viewportAnim = {
      fromTx: this.currentTransform.x,
      fromTy: this.currentTransform.y,
      fromK: this.currentTransform.k,
      toTx: tx,
      toTy: ty,
      toK: kClamped,
      startTime: performance.now(),
      durationMs,
    };
    this.hasUserInteracted = true;
  }

  private advanceViewport(): void {
    const anim = this.viewportAnim;
    if (!anim) return;
    const t = Math.min((performance.now() - anim.startTime) / anim.durationMs, 1);
    const e = easeCubicOut(t);
    const tx = anim.fromTx + (anim.toTx - anim.fromTx) * e;
    const ty = anim.fromTy + (anim.toTy - anim.fromTy) * e;
    const k = anim.fromK + (anim.toK - anim.fromK) * e;
    const next = zoomIdentity.translate(tx, ty).scale(k);
    this.applyTransform(next);
    if (t >= 1) {
      // onDone 可能接力下一段相机动画（zoom-through 过渡两段式）：先清 anim 再回调，
      // 否则接力段刚建好就被这里的置 null 杀掉；只在无人接管时同步 d3 终态
      // （有接力段时 d3 内部停在上一段终态，待接力段跑完统一对齐——与任何在途动画一致）。
      const done = anim.onDone;
      this.viewportAnim = null;
      done?.();
      if (!this.viewportAnim) this.syncD3Transform(next);
    }
  }

  /** 把被拖节点钉到指定图坐标（写 x/y/fx/fy；sim 运行时 fx/fy 固定，x/y 落在 fx/fy 处） */
  private pinGraph(node: SimNode, x: number, y: number): void {
    node.x = x;
    node.y = y;
    node.fx = x;
    node.fy = y;
    this.geometryDirty = true; // 单击钉住/未过阈值拖拽：不加热 sim 也在动几何
  }

  /** 过拖动阈值后只更新锚点和两跳内的邻居，不让全图重新升温。 */
  private activateDragFluid(): void {
    const anchor = this.dragNodeKey && this.nodeById.get(this.dragNodeKey);
    if (!anchor) return;
    this.sim?.stop().alpha(0);
    this.pendingReframe = null;
    this.dragFluidActive = true;
    this.springs = new LocalSprings(anchor, this.adjacency, this.nodeById);
    this.setMotionMode(true);
  }

  private endDragFluid(): void {
    this.dragFluidActive = false;
    this.dragNodeKey = null;
    this.setMotionMode(false);
    if (!this.springs) return;
    for (let i = 0; i < 8; i++) this.springs.step();
    this.springs = null;
    this.layout?.save(this.nodes);
  }

  /** 移动降质：拖拽期间隐藏标签 + minimap 暂停（collide 不迭代降级——保帧也保 spring 手感）。 */
  setMotionMode(active: boolean): void {
    this.motionMode = active;
    if (active) {
      // 隐藏标签：拖拽期不重测/重传标签纹理
      for (const rd of this.previousLabels) rd.label!.visible = false;
    } else {
      this.geometryDirty = true; // 松手恢复：标签 + minimap 同步要回来
    }
  }

  // ── 交互（d3-zoom + d3-drag，Quartz 同款）──

  private bindZoomAndDrag(): void {
    const canvas = this.canvas;

    this.zoomBehavior = zoom<HTMLCanvasElement, unknown>()
      .extent([
        [0, 0],
        [this.width, this.height],
      ])
      .scaleExtent([K_MIN, K_MAX])
      .on('zoom', (event: { transform: ZoomTransform }) => {
        if (this.suppressZoom) return;
        // 用户手势清过渡（进入式导航 T2）：不让进行中的场景过渡卡死滚轮/双指导航
        this.cancelTransition();
        this.cameraGestureRevision++;
        this.hasUserInteracted = true;
        this.applyTransform(event.transform);
      });
    // 关键：drag 必须先于 zoom 注册。d3-zoom 的 mousedown 每次都会
    // stopImmediatePropagation()；而 d3-drag 仅在命中 subject（节点）时才 stop
    // —— 先注册 drag，则「命中节点 → 拖节点」「空白 → d3-drag 提前 return → zoom 平移」。
    select<HTMLCanvasElement, SimNode | undefined>(canvas).call(
      drag<HTMLCanvasElement, SimNode | undefined>()
        .container(() => canvas)
        .subject(event => this.large
          ? this.hitTest(event.sourceEvent.touches?.[0] ?? event.sourceEvent) ?? undefined
          : this.hoveredNodeId ? this.nodeById.get(this.hoveredNodeId) : undefined)
        .on('start', (event: D3DragEvent<HTMLCanvasElement, SimNode | undefined, SimNode | undefined>) => {
          const subj = event.subject;
          if (!subj) return;
          this.clearWheelGesture();
          this.dragStartTime = Date.now();
          this.dragStartXY = { x: event.x, y: event.y };
          this.dragNodeAnchor = { x: subj.x!, y: subj.y! };
          this.dragFluidActive = false;
          this.dragNodeKey = subj.id;
          this.dragging = true;
          this.layoutRevision++;
          this.hasUserInteracted = true; // 交互过 → 拖拽松手后 sim end 不再重新 fit（防视口 pop）
          this.pinGraph(subj, subj.x!, subj.y!);
        })
        .on('drag', (event: D3DragEvent<HTMLCanvasElement, SimNode | undefined, SimNode | undefined>) => {
          const subj = event.subject;
          if (!subj || !this.dragStartXY || !this.dragNodeAnchor) return;
          const startPx = this.dragStartXY;
          const moveDist = Math.hypot(event.x - startPx.x, event.y - startPx.y);
          const k = this.currentTransform.k;
          // 累计图坐标位移（屏幕位移/k，拖拽期相机冻结，k 恒定）
          const accum = { x: (event.x - startPx.x) / k, y: (event.y - startPx.y) / k };
          const gx = this.dragNodeAnchor.x + accum.x;
          const gy = this.dragNodeAnchor.y + accum.y;

          if (!this.dragFluidActive) {
            if (moveDist > DRAG_THRESHOLD) {
              // 过阈值才启动流体：延后到此刻（mousedown 不装）→ 单击选中不触发任何位移，无点击抖动
              this.activateDragFluid();
            } else {
              // 未过阈值：仅钉被拖节点跟随光标（不动其它、不加热 sim、不进入降质）
              this.pinGraph(subj, gx, gy);
              return;
            }
          }

          if (!this.dragFluidActive) return; // activateDragFluid 可能因 sim 缺失等提前返回（安全兜底）
          // 锚点跟随光标，下一帧只更新两跳以内的邻居。
          this.pinGraph(subj, gx, gy);
        })
        .on('end', (event: D3DragEvent<HTMLCanvasElement, SimNode | undefined, SimNode | undefined>) => {
          const subj = event.subject;
          if (!subj) return;
          const wasFluid = this.dragFluidActive;
          subj.fx = null;
          subj.fy = null;
          this.dragging = false;
          const moved = this.dragStartXY
            ? Math.hypot(event.x - this.dragStartXY.x, event.y - this.dragStartXY.y)
            : Infinity;
          this.dragStartXY = null;
          if (wasFluid) {
            this.endDragFluid();
          } else {
            // 单击路径（未过阈值）：零力零运动。清掉 start 时记录的拖拽状态（fluid 未启动，不触发物理）。
            this.dragNodeAnchor = null;
            this.dragNodeKey = null;
            if (Date.now() - this.dragStartTime < 500 && moved <= CLICK_MOVE_TOLERANCE) {
              // trunk 簇团单击：延迟派发给双击留取消窗（双击簇团 no-op，T2 deferred minor）；
              // hub/成员立即打开文件（铁律零延迟）。
              // 即时选中反馈（真机验收 round 4）：250ms 取消窗内先上选中环+放大，
              // 「点击→有反应」零延迟，窗口从死等变蓄势（丝滑度对齐返回动画）。
              if (subj.trunkCluster) {
                this.selectNode(subj.id);
                this.scheduleTrunkClusterClick(subj.id);
              } else this.callbacks.onNodeClick?.(subj.id, toEngineNode(subj));
            }
          }
        }),
    );

    select<HTMLCanvasElement, unknown>(canvas).call(this.zoomBehavior);
    // 关闭 d3-zoom 默认双击缩放，由 Molio 处理双击（打开文件 / fit）
    // 注意：dblclick.zoom 是 selection 层 DOM 监听，须用 select().on() 移除（zoomBehavior.on 只认 start/zoom/end）
    select<HTMLCanvasElement, unknown>(canvas).on('dblclick.zoom', null);
  }

  private bindNativeEvents(): void {
    this.canvas.addEventListener('pointermove', this.onLargePointer);
    this.canvas.addEventListener('pointerleave', this.onLargeLeave);
    this.canvas.addEventListener('wheel', this.onLevelWheel, { passive: true, capture: true });
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    this.canvas.addEventListener('click', this.onCanvasClick);
  }

  private onLargePointer = (event: PointerEvent): void => {
    if (!this.large || this.dragging || event.buttons) return;
    const node = this.hitTest(event);
    if (node) {
      this.canvas.style.cursor = 'pointer';
      if (this.hoveredNodeId !== node.id || this.hoverLingerTimer) this.onNodePointerOver(node.id);
    } else this.onLargeLeave();
  };

  private onLargeLeave = (): void => {
    if (!this.large || this.dragging) return;
    this.canvas.style.cursor = '';
    if (this.hoveredNodeId && !this.hoverLingerTimer) this.onNodePointerLeave(this.hoveredNodeId);
  };

  private clearWheelGesture(): void {
    if (this.zoomTimer) clearTimeout(this.zoomTimer);
    this.zoomTimer = null;
    this.wheelDelta = 0;
    this.wheelStartedBeyondFit = false;
    this.wheelAnchor = null;
  }

  // Listen in capture phase: d3-zoom consumes wheel events. One sustained
  // gesture enters at most one cluster. Ordinary pan, fit and search never drill.
  private onLevelWheel = (event: WheelEvent): void => {
    if (this.dragging || this.transitionActive || this.paused || !event.deltaY) return;
    if (event.ctrlKey) {
      this.clearWheelGesture(); // 触控板双指捏合只缩放
      return;
    }
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
    if (delta * this.wheelDelta < 0) this.clearWheelGesture();
    if (delta > 0 && this.wheelDelta === 0) {
      // 一次手势不能既缩到全景又退层。偏离中心导致节点仍在画外时也只缩放。
      const { x, y, k } = this.currentTransform;
      const min = this.large ? 0.01 : K_MIN;
      this.wheelStartedBeyondFit = k <= Math.max(min, this.fitScale * 0.65) && this.nodes.every(n => {
        const sx = x + ((n.x ?? 0) + this.width / 2) * k;
        const sy = y + ((n.y ?? 0) + this.height / 2) * k;
        const r = n.radius * k;
        return sx >= r && sx <= this.width - r && sy >= r && sy <= this.height - r;
      });
    }
    if (delta < 0) {
      if (!this.trunkMode) return;
      const target = this.hitTest(event);
      if (!target?.trunkCluster) {
        this.clearWheelGesture();
        return;
      }
      if (this.wheelAnchor !== target.id) this.clearWheelGesture();
      this.wheelAnchor = target.id;
    }
    this.wheelDelta += delta;
    if (this.zoomTimer) clearTimeout(this.zoomTimer);
    this.zoomTimer = setTimeout(() => {
      const amount = this.wheelDelta, anchor = this.wheelAnchor;
      const exit = this.wheelStartedBeyondFit && amount >= 420;
      this.clearWheelGesture();
      if (this.destroyed || this.dragging || this.transitionActive || this.paused) return;
      const ratio = this.currentTransform.k / this.fitScale;
      if (anchor && this.trunkMode && (ratio >= 1.8 || (amount <= -420 && this.currentTransform.k >= K_MAX))) {
        this.callbacks.onTrunkClusterClick?.(anchor);
      } else if (exit) {
        this.callbacks.onZoomOutLayer?.();
      }
    }, 180);
  };

  /** 点击空白：清除搜索选中（选中态的强淡出会压制 hover，给用户一个还原手段） */
  private onCanvasClick = (e: MouseEvent): void => {
    if (this.selectedId === null) return;
    if (this.hitTest(e)) return; // 点中节点：跳转由 drag end 的单击判定负责
    this.selectedId = null;
    this.selectionDirty = true;
    this.updateFocusAndRender();
  };

  private onDoubleClick = (e: MouseEvent): void => {
    const node = this.hitTest(e);
    this.cameraGestureRevision++;
    this.hasUserInteracted = true;
    if (node) {
      if (node.trunkCluster) {
        // 双击簇团 = no-op：取消第一次单击排定的进入回调（第二次 end 也会重排，此处统一清）。
        // 若本次双击的第一击已上即时选中环，一并撤掉（恢复 no-op 语义，不留残环）。
        if (this.trunkClickDefer) {
          clearTimeout(this.trunkClickDefer);
          this.trunkClickDefer = null;
        }
        if (this.selectedId === node.id) {
          this.selectedId = null;
          this.selectionDirty = true;
          this.updateFocusAndRender();
        }
        return;
      }
      // 死链节点也触发双击（由 GraphPage 决定：新建空白页并打开）
      this.callbacks.onNodeDoubleClick?.(node.id, toEngineNode(node));
    } else {
      // 过渡窗口（T3 守卫）：双击空白 fit 跳过——fitView 会孤儿化在途场景过渡
      if (this.transitionActive) return;
      this.fitView({ animate: true });
    }
  };

  /** 簇团单击延迟派发（TRUNK_CLUSTER_CLICK_DEFER_MS）：双击第二击的 dblclick 事件会取消。 */
  private scheduleTrunkClusterClick(clusterId: string): void {
    if (this.trunkClickDefer) clearTimeout(this.trunkClickDefer);
    this.trunkClickDefer = setTimeout(() => {
      this.trunkClickDefer = null;
      this.callbacks.onTrunkClusterClick?.(clusterId);
    }, TRUNK_CLUSTER_CLICK_DEFER_MS);
  }

  /** 双击命中检测：canvas 坐标 → simulation 坐标 */
  private hitTest(e: MouseEvent): SimNode | null {
    const rect = this.canvas.getBoundingClientRect();
    const gx = (e.clientX - rect.left - this.currentTransform.x) / this.currentTransform.k - this.width / 2;
    const gy = (e.clientY - rect.top - this.currentTransform.y) / this.currentTransform.k - this.height / 2;
    let best: SimNode | null = null;
    let bestDist = Infinity;
    for (const n of this.nodeById.values()) {
      if (n.x == null || n.y == null) continue;
      const dx = n.x - gx, dy = n.y - gy;
      const dist = dx * dx + dy * dy;
      const hitRadius = Math.max(n.radius * 1.5, this.large ? 4 / this.currentTransform.k : 8);
      if (dist < hitRadius * hitRadius && dist < bestDist) {
        bestDist = dist;
        best = n;
      }
    }
    return best;
  }

  private readonly renderFrame = (time: number): void => {
    if (this.destroyed) return;
    if (this.springs) {
      this.springs.step();
      this.geometryDirty = true;
    }
    this.advanceViewport(); // 视口动画步进（内部走 applyTransform → transformDirty）
    const tweensActive = time < this.tweenUntil;
    for (const t of this.tweens.values()) t.update(time); // onUpdate 置 edgesDirty

    // P0-1：先读后清——本帧消费一次，未标记的工作全部跳过（空闲帧零绘制）
    const geometryDirty = this.geometryDirty;
    this.geometryDirty = false;
    const transformDirty = this.transformDirty;
    this.transformDirty = false;
    const selectionDirty = this.selectionDirty;
    this.selectionDirty = false;

    if (geometryDirty) {
      this.geometryRevision++;
      const cx = this.width / 2;
      const cy = this.height / 2;
      const moved = this.edgeBatch ? new Set<string>() : undefined;
      for (const n of this.nodeRenderData) {
        const d = n.simulationData;
        if (d.x == null || d.y == null) continue;
        const x = d.x + cx;
        const y = d.y + cy;
        if (n.gfx.x === x && n.gfx.y === y) continue;
        moved?.add(d.id);
        n.gfx.position.set(x, y);
      }
      this.redrawEdges(moved);
      this.edgesDirty = false;
    } else if (this.edgesDirty) {
      this.redrawEdges([]);
      this.edgesDirty = false;
    }

    // 拖拽降质：位移场期跳过标签重排（标签已隐藏）与 minimap 重绘监听
    if (!this.motionMode && (geometryDirty || transformDirty)) {
      this.syncLabels();
      for (const listener of this.renderListeners) listener();
    }
    if (geometryDirty || transformDirty || selectionDirty) this.syncSelectionRing();

    // 无脏且 tween 已停 → 整帧跳过 renderer.render（空闲期 CPU 断崖的本体）
    if (geometryDirty || transformDirty || tweensActive || selectionDirty) {
      this.app.renderer.render(this.stage);
    }
    this.rafId = requestAnimationFrame(this.renderFrame);
  };
}

// ── Helpers ──

function makeTweenNode(group: Group): TweenNode {
  return {
    update: (time) => group.update(time),
    stop() {
      group.getAll().forEach((tw) => tw.stop());
    },
  };
}

/** d3 forceLink 默认强度：1/min(度数source, 度数target)；但当一边是超级 hub（度数>阈值）时按 1/√max 大幅减弱 */
function defaultLinkStrength(adjacency: ReadonlyMap<string, ReadonlySet<string>>) {
  // 公式本体在 contracts.autoLinkStrength（H3 单一来源：daemon 预跑共用同一语义）
  return (l: SimLink) => {
    const s = l.source as SimNode;
    const t = l.target as SimNode;
    return autoLinkStrength(adjacency.get(s.id)?.size ?? 1, adjacency.get(t.id)?.size ?? 1);
  };
}

function collideRadius(d: SimNode): number {
  // 公式（×5+4 封顶 100）在 graphUtils.collideRadiusValue——mini-sim/布局 worker 共用同一来源。
  // 封顶动机：deg-683 巨型 hub 的 collide（radius*5+4 = 285）会让任何扰动在星形图里被放大成连锁爆炸。
  return collideRadiusValue(d.radius);
}

function toEngineNode(n: SimNode): EngineNode {
  return {
    key: n.id,
    label: n.text,
    path: n.path,
    linkCount: n.linkCount,
    nodeType: n.nodeType ?? null,
    dead: n.dead,
    trunkCluster: n.trunkCluster,
  };
}
