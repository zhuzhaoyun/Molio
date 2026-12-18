// apps/web/src/components/kb/KbChatSessionsPanel.tsx
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  kbChatSessionsStore, useKbChatSessions, useKbChatActiveSessionId, useKbChatPanelOpen,
  MAX_CHAT_SESSIONS,
} from '../../stores/kbChatSessionsStore';
import { useCurrentContext } from '../../stores/currentContextStore';
import { ChatIcon } from '../icons';
import { useActiveVaultId } from '../../stores/vaultStore';
import { CHAT_ROUTE, isFullscreenRoute } from '../../routes';
import { withSurfaceTransitionSync, skipSurfaceTransition } from '../../stores/surfaceTransition';
import { ChatSessionTabBar } from './ChatSessionTabBar';
import { KbChatSession } from './KbChatSession';
import { useKbChatSessionApi } from './KbChatSessionsProvider';
import { WIKI_PROMPTS, WIKI_INGEST_PROMPT, WIKI_TITLES, wrapDiagnoseDirective } from './kbChatPrompts';
import { ConfirmDialog } from './KbModals';
import { CheckupDialog } from '../diagnostics/CheckupDialog';
import { api } from '../../api/client';
import { setCheckupOpen, useCheckupOpen } from '../../stores/checkupStore';
import './KbChatSessionsPanel.css';

export interface KbChatSessionsPanelHandle {
  runWikiOp: (opts: { mode: 'build' | 'lint' | 'ingest'; filePath?: string; isDirectory?: boolean }) => void;
  /** Molio 体检面板的「让 AI 帮我看」：总开新 qa 会话并发送带诊断指令的消息。 */
  askDoctor: (message: string) => void;
  openQa: (opts: { filePath: string | null; vaultId: string | null; selectedText?: string | null }) => void;
  /** 打开历史会话（方案 D：任意页面就地打开，不跳转知识库页）。 */
  openConversation: (conversationId: string) => void;
  /**
   * 会话（conversation）被删除后的收敛：清空任何正加载该 conversation 的标签
   * （不关闭标签，只是把它的消息与 conversationId 清掉 → 主页/面板回到空态）。
   * 历史页勾选删除 / 主页输入框历史下拉 / 面板历史下拉 共用。
   */
  resetConversations: (ids: string[]) => void;
  /**
   * 请求关闭一个会话标签（全屏页头的标签栏用）：运行中 → 弹「中断/后台继续」确认框
   * （与面板内关闭同一条流程，守卫只此一份）；空闲 → 直接关。确认框经 portal 渲染，
   * 全屏态（面板 DOM 让位）下同样可见。
   */
  requestCloseSession: (id: string) => void;
}

interface WikiOpOpts { mode: 'build' | 'lint' | 'ingest'; filePath?: string; isDirectory?: boolean }

/* 面板宽度：默认 500，可拖拽 320–720 并持久化（超视口时由 CSS max-width:min(90vw,720px) 收住） */
const PANEL_WIDTH_DEFAULT = 500;
const PANEL_WIDTH_MIN = 320;
const PANEL_WIDTH_MAX = 720;
const STORAGE_KEY_WIDTH = 'molio.kb.chatPanelWidth';

// 拖宽上限必须与 CSS max-width: min(90vw, 720px) 一致：窄窗口（<800px）下 90vw < 720，
// 若 JS 仍按 720 clamp，inline width 会超过渲染上限，而 left = opposite - w 按 inline 算，
// 导致右缘漂移、面板偏出屏（释放后再跳回 = 「不连续位移」）。这里把上限压到 min(720, 90vw)。
function clampPanelWidth(w: number): number {
  const vwMax = typeof window !== 'undefined' ? Math.round(window.innerWidth * 0.9) : PANEL_WIDTH_MAX;
  const max = Math.min(PANEL_WIDTH_MAX, vwMax);
  return Math.min(max, Math.max(PANEL_WIDTH_MIN, Math.round(w)));
}
/** 悬浮位置按当前视口 clamp：持久化的 left/top 可能是在更大的窗口里保存的（换显示器 /
    缩窗之后），恢复时裸用会把面板整个摆到视口外——宽/高各有 CSS max 兜底，位置是
    唯一没有保护的恢复值（2026-10-09「停靠切悬浮后面板消失」的根因）。语义与拖拽
    clampMoveX/clampMoveY 一致：至少留 80px 横向 / 48px 纵向可见条带，摸得到就拖得回。 */
function clampFloatPos(p: { left: number; top: number }, w: number): { left: number; top: number } {
  const left = Math.min(Math.max(Math.round(p.left), -(w - 80)), window.innerWidth - 80);
  const top = Math.min(Math.max(Math.round(p.top), 8), window.innerHeight - 48);
  return { left, top };
}
function readPanelWidth(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_WIDTH);
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n)) return clampPanelWidth(n);
    }
  } catch { /* storage unavailable */ }
  return PANEL_WIDTH_DEFAULT;
}

/* 面板高度：默认撑满视口（CSS calc(100vh-96px)，null = 未自定义 → 用 CSS 默认随视口自适应），
   顶缘可拖拽 320–视口高-96 并持久化（超视口时由 CSS max-height 收住）。 */
const PANEL_HEIGHT_MIN = 320;
const STORAGE_KEY_HEIGHT = 'molio.kb.chatPanelHeight';

function clampPanelHeight(h: number): number {
  const max = Math.max(window.innerHeight - 96, PANEL_HEIGHT_MIN);
  return Math.min(max, Math.max(PANEL_HEIGHT_MIN, Math.round(h)));
}
function readPanelHeight(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HEIGHT);
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n)) return clampPanelHeight(n);
    }
  } catch { /* storage unavailable */ }
  return null;
}

/* 双形态：悬浮（默认，可拖拽位置/尺寸）与停靠侧边栏（页头之下、右缘、可拖宽）。
   形态按页记忆并持久化（KB 页默认停靠、其余页面默认悬浮）；悬浮位置持久化；
   形态切换经按钮（带过渡动画）或拖拽（瞬时）。 */
const STORAGE_KEY_DOCK_MODE_BY_PAGE = 'molio.kb.chatDockModeByPage';
const STORAGE_KEY_FLOAT_POS = 'molio.kb.chatFloatPos';

function defaultDockFor(_page: string): 'float' | 'dock' {
  // **默认停靠**（含此前默认悬浮的其余页面）：浮动态是浮在内容上的，一定会遮住右侧内容
  // ——实测 /settings 的更新卡链接、/resources 的搜索框与分类、/history 的行操作都被盖住。
  // 停靠配 `.entry-main` 的让位才是真的不遮挡，所以它是对所有页面的默认。
  // 用户若把某页拖成悬浮，那一页的记忆会保留（用户偏好规则：显式选择必须被尊重）。
  return 'dock';
}

function readDockModeByPage(): Record<string, 'float' | 'dock'> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_DOCK_MODE_BY_PAGE);
    if (raw) {
      const m = JSON.parse(raw);
      if (m && typeof m === 'object') return m as Record<string, 'float' | 'dock'>;
    }
  } catch { /* storage unavailable */ }
  return {};
}
/** 形态记忆的写入点（`setDockMode` 与「离开全屏降级」两处共用，避免复制一段持久化逻辑）。 */
function persistDockByPage(next: Record<string, 'float' | 'dock'>): void {
  try { localStorage.setItem(STORAGE_KEY_DOCK_MODE_BY_PAGE, JSON.stringify(next)); } catch { /* storage unavailable */ }
}
function readFloatPos(): { left: number; top: number } | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FLOAT_POS);
    if (raw) {
      const p = JSON.parse(raw) as { left?: unknown; top?: unknown };
      if (typeof p.left === 'number' && typeof p.top === 'number') {
        return { left: p.left, top: p.top };
      }
    }
  } catch { /* storage unavailable */ }
  return null;
}

// 面板不再从 App 接收 props：历史下拉删除后的收敛由面板自己处理（handle.resetConversations）。
interface Props {
  /** 「让 AI 帮我看」按钮的可用门槛（体检本身不依赖 AI——缺 agent 只少一个解读入口）。 */
  agentId: string | null;
}

export const KbChatSessionsPanel = forwardRef<KbChatSessionsPanelHandle, Props>(function KbChatSessionsPanel(
  { agentId }, ref,
) {
  const location = useLocation();
  const navigate = useNavigate();
  const sessions = useKbChatSessions();
  const activeSessionId = useKbChatActiveSessionId();
  // 上下文改从全局 store 读（方案 D：面板常驻 App 层，任意页面可用，不依赖 KB 页 props）
  const { filePath, page } = useCurrentContext();
  const panelOpen = useKbChatPanelOpen();
  // 活跃库 id 取自 vaultStore（不是 currentContext.vault）：后者要等库列表回来才有对象，
  // 期间会是 null —— 会话归属的判据必须是稳定的 id（与 store 的作用域一致）。
  const currentVaultId = useActiveVaultId();
  const currentFilePath = filePath;

  // 切换打开的文档 → 当前 qa 会话的引用 chip 跟着切（拍板：始终跟随当前文档，
  // 对话进行中也一样）。只跟随**已绑定文档**的会话（filePath 非空）——库级会话
  // 本来就没有 chip，不该被切换文档塞进来一个；图谱/发布等「可见上下文是库」时
  // currentFilePath 为 null → 不改绑（与 openQa 的 null 约定一致）。
  // 写回 store 而不是只改视图：重新挂载的 composer 与全屏态都从同一份
  // session.filePath 播种 chip。
  useEffect(() => {
    if (!currentFilePath) return;
    const active = kbChatSessionsStore.getActiveSession();
    if (!active || active.mode !== 'qa' || !active.filePath) return;
    if (active.filePath === currentFilePath) return;
    kbChatSessionsStore.updateSession(active.id, {
      filePath: currentFilePath,
      vaultId: currentVaultId ?? active.vaultId,
    });
  }, [currentFilePath, currentVaultId]);

  const [pendingSelection, setPendingSelection] = useState<string | null>(null);
  // #5: pendingSelection 归属的会话 id（null = 无）。只投给目标会话，避免广播给所有空会话、
  // 被任意会话的首条消息消费。
  const [pendingSelectionSessionId, setPendingSelectionSessionId] = useState<string | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{ show: boolean; title: string; message: string }>({ show: false, title: '', message: '' });
  const [toast, setToast] = useState<string | null>(null);
  // 关闭「运行中会话」的确认态（ref 作真值源，state 触发渲染）
  const [closePendingOpen, setClosePendingOpen] = useState(false);
  // 面板宽度：初值从 localStorage 读，拖拽后持久化（宽度自适应由 CSS max-width 兜底）
  const [panelWidth, setPanelWidth] = useState<number>(readPanelWidth);
  // 面板高度：null = 未自定义 → CSS 默认（calc(100vh-96px) 随视口自适应），拖拽后持久化
  const [panelHeight, setPanelHeight] = useState<number | null>(readPanelHeight);
  // 形态按页记忆：dockByPage 存每页上次的形态（持久化），dockMode 是当前页生效形态。
  // 'float' 悬浮（可拖位置/尺寸）| 'dock' 停靠侧边栏（可拖宽）。
  const [dockByPage, setDockByPage] = useState<Record<string, 'float' | 'dock'>>(readDockModeByPage);
  const [dockMode, setDockModeState] = useState<'float' | 'dock'>(() =>
    dockByPage[page] ?? defaultDockFor(page),
  );

  // 按页记忆停靠形态 + 「离开全屏落停靠」：**渲染期推导**（React「props 变化时调整状态」
  // 模式），而非 effect 补设 —— effect 在 commit 之后才跑，VT 的新快照会抓到错误形态
  // （「全屏→停靠」形变的第一帧就不是停靠）。prevPageRef 守卫：只在 page 真正变化时推导
  // 一次。之所以不依赖预登记的降级意图：全屏态在上下文里就叫 'home'，**上一页是 'home'**
  // 这个事实本身就覆盖了所有离开方式（最小化按钮、导航栏、浏览器后退、molio:// 深链）。
  const prevPageRef = useRef(page);
  if (prevPageRef.current !== page) {
    const from = prevPageRef.current;
    prevPageRef.current = page;
    // 离开全屏 → 落**停靠**（不遮挡：浮动态实测会遮住 settings 的更新卡链接、resources
    // 的搜索框与分类、history 的行操作），并写进这一页的记忆（用户偏好规则：之后手动
    // 切回悬浮仍会被记住）。
    const degrade = from === 'home' && page !== 'home';
    const next: 'float' | 'dock' = degrade ? 'dock' : (dockByPage[page] ?? defaultDockFor(page));
    setDockModeState(next);
    if (degrade) {
      const nextMap = { ...dockByPage, [page]: 'dock' as const };
      setDockByPage(nextMap);
      persistDockByPage(nextMap);
    }
  }
  // 悬浮位置（left/top）。null = 未移动过 → CSS 默认右下角。持久化。
  const [floatPos, setFloatPos] = useState<{ left: number; top: number } | null>(readFloatPos);
  const panelElRef = useRef<HTMLDivElement>(null);
  // handleEl 记录手柄元素：is-dragging 加在手柄上（pointerdown 的 e.currentTarget），
  // 结束/兜底时须从「同一个手柄」移除（此前误从面板移除 → is-dragging 永远残留）。
  // opposite = 被拖边的对侧边缘（宽度=右缘、高度=下缘）：拖动期间钉死对侧、被拖边跟随光标，
  // 不依赖 CSS 锚在 left/right（面板被移动后 inline left 固定时，旧逻辑会让被拖边钉死、对侧外扩）。
  const dragRef = useRef<{ startX: number; startWidth: number; opposite: number; handleEl: HTMLElement } | null>(null);
  const heightDragRef = useRef<{ startY: number; startHeight: number; opposite: number; handleEl: HTMLElement } | null>(null);
  // 头部拖拽移动悬浮位置（moveRef 真值源：拖动中直接写 DOM，release 时提交 floatPos）
  const moveRef = useRef<{ grabX: number; grabY: number; fromDock: boolean } | null>(null);
  // 拖宽实时值（真值源）：拖动中写 DOM 的同时记到 ref，release 从 ref 提交。
  // 不依赖 el.style.width —— 真实环境里它可能在释放前被清空/覆盖（重渲染/捕获丢失/指针
  // 在窗口外松开由 window 兜底处理），导致提交回退到旧 panelWidth（「拖到最大松开回到拖前宽度」）。
  const dragWidthRef = useRef<number | null>(null);
  // floatPos 的 ref 镜像：window 兜底清理（[] deps effect）需要读当前 floatPos 判断
  // 释放时是否保留拖拽左缘（避免悬浮已移动的面板被清 left 后落到默认右侧位）。
  const floatPosRef = useRef(floatPos);
  useEffect(() => { floatPosRef.current = floatPos; }, [floatPos]);
  // 视口缩放跟随：悬浮 left/top 是渲染期 clampFloatPos 算的，但 resize 不触发渲染——
  // 缩窗后面板悬在旧坐标（横向尤甚：ResizeObserver 只被高度变化触发）。监听 resize
  // 触发一帧重渲染即可收敛；持久化**不回写**——存的坐标是用户的所选位置，还原窗口
  // 后原位恢复（恢复/渲染路径本来就会按当时视口 clamp）。拖拽中（头部移动 / 宽高手柄）
  // 几何由手势直写 DOM，重渲染会打架，跳过。
  useEffect(() => {
    const onResize = () => {
      if (moveRef.current || dragRef.current || heightDragRef.current) return;
      setFloatPos((prev) => (prev ? { ...prev } : prev));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const docked = dockMode === 'dock';
  // 知识库页停靠 = 还原改动前的「页内分栏」：面板从页顶占满整高、贴右缘，
  // 文档区经 --chat-dock-w 让出等宽 → 问答与文档分栏而非覆盖。其他页面停靠仍是
  // 页头之下的悬浮式侧边栏（--dock 基础几何）。
  const dockKb = docked && page === 'knowledge';
  // 停靠形态不应用高度/位置 inline（几何交给 --dock）；悬浮形态应用自定义高度与位置
  const panelStyle: React.CSSProperties = { width: panelWidth };
  if (!docked) {
    panelStyle.height = panelHeight ?? undefined;
    if (floatPos) {
      // 恢复经 clamp：持久化值可能出自更大的窗口（见 clampFloatPos 注释）。在渲染处而非
      // readFloatPos 处 clamp——窗口此后再变小、任意一次重渲染也会重新收敛到视口内。
      const pos = clampFloatPos(floatPos, panelWidth);
      panelStyle.left = pos.left;
      panelStyle.top = pos.top;
    }
  }

  // 停靠形态的文档区联动：把面板当前宽度同步到根节点的 --chat-dock-w，
  // .kb-shell 的 padding-right 消费它 → 文档区实时重排（拖宽时逐帧跟随，无需逐帧 setState）。
  // ResizeObserver 监听面板宽度变化（拖拽/提交/重载初始化都覆盖），只在
  // 「停靠 + 打开 + KB 页」时生效，其余情况置 0（文档区恢复全宽）。
  const syncDockVar = useCallback(() => {
    const el = panelElRef.current;
    if (!el) return;
    const active = dockMode === 'dock' && panelOpen;
    document.documentElement.style.setProperty('--chat-dock-w', active ? `${el.offsetWidth}px` : '0px');
  }, [dockMode, panelOpen]);
  // deps 里必须有 fullscreen：离开全屏那一刻，面板的 DOM 才刚重新出现，而 dockMode/panelOpen
  // 都可能在全屏期间已被改掉（navigate(-1) 异步换页 → panelOpen 先行）—— 只靠它们俩做依赖，
  // effect 不会在换页时重跑，新元素的 ResizeObserver 就建立不起来，--chat-dock-w 永远是 0。
  const fullscreenSurface = isFullscreenRoute(location.pathname);
  useEffect(() => {
    const el = panelElRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => syncDockVar());
    ro.observe(el);
    syncDockVar();
    return () => {
      ro.disconnect();
      document.documentElement.style.setProperty('--chat-dock-w', '0px');
    };
  }, [syncDockVar, fullscreenSurface]);

  const commitWidth = useCallback((w: number) => {
    const clamped = clampPanelWidth(w);
    setPanelWidth(clamped);
    try { localStorage.setItem(STORAGE_KEY_WIDTH, String(clamped)); } catch { /* storage unavailable */ }
  }, []);
  // 边缘跟随光标：拖左缘向左 → 变宽、向右 → 变窄，右缘始终钉死、左缘跟随光标。
  // 拖动中直接写 DOM 避免每帧 setState 重渲染。用几何记录对侧边缘，而非依赖 CSS 锚点
  // （面板被移动后 inline left 固定，若只改 width 会让「被拖的边钉死、对侧外扩」反直觉）。
  const onResizePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    skipSurfaceTransition();
    const el = panelElRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const handleEl = e.currentTarget as HTMLElement;
    dragRef.current = { startX: e.clientX, startWidth: rect.width, opposite: rect.right, handleEl };
    handleEl.classList.add('is-dragging');
    handleEl.setPointerCapture(e.pointerId);
    document.body.classList.add('kb-resizing');
  }, []);
  const onResizePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const el = panelElRef.current;
    if (!d || !el) return;
    const w = clampPanelWidth(d.startWidth + (d.startX - e.clientX));
    dragWidthRef.current = w; // 真值源，release 从这提交
    el.style.width = `${w}px`;
    // over-constrained 时 left 生效：显式左缘 = 对侧右缘 - 宽 → 右缘钉死、左缘跟随光标
    el.style.left = `${d.opposite - w}px`;
  }, []);
  const onResizePointerEnd = useCallback(() => {
    const el = panelElRef.current;
    const d = dragRef.current;
    dragRef.current = null;
    // is-dragging 是加在手柄上的（见 pointerdown），必须从同一手柄移除；面板兜底。
    d?.handleEl.classList.remove('is-dragging');
    if (el) {
      el.classList.remove('is-dragging');
      // 从 dragWidthRef 提交（真值源），不依赖 el.style.width —— 避免其被清空/覆盖时
      // 回退到旧 panelWidth（「拖到最大松开回到拖前宽度」）。
      const w = clampPanelWidth(dragWidthRef.current ?? panelWidth);
      dragWidthRef.current = null;
      const left = parseFloat(el.style.left);
      // 保持 inline width 为提交值（而非清空）——避免中间帧闪回 CSS 基础宽 500，
      // 让 ResizeObserver/--chat-dock-w 误同步到旧宽度。
      el.style.width = `${w}px`;
      if (docked) {
        // 停靠：几何交给 CSS right:0，清掉 inline left
        el.style.left = '';
      } else if (floatPos && Number.isFinite(left)) {
        // 悬浮且面板被移动过：保持拖拽左缘（不清空，避免先落回 CSS right:24 默认位
        // 再跳回 = 视觉上的「瞬移到最右侧」），并同步进 floatPos 供后续重渲染沿用。
        el.style.left = `${Math.round(left)}px`;
        const p = { left: Math.round(left), top: floatPos.top };
        setFloatPos(p);
        try { localStorage.setItem(STORAGE_KEY_FLOAT_POS, JSON.stringify(p)); } catch { /* storage unavailable */ }
      } else {
        // 悬浮 + 默认位：清 left → CSS right:24px（面板本就在默认位，无跳变）
        el.style.left = '';
      }
      commitWidth(w);
    }
    document.body.classList.remove('kb-resizing');
  }, [panelWidth, commitWidth, docked, floatPos, setFloatPos]);
  const onResizeKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); commitWidth(panelWidth - 20); }
    if (e.key === 'ArrowRight') { e.preventDefault(); commitWidth(panelWidth + 20); }
  }, [panelWidth, commitWidth]);

  const commitHeight = useCallback((h: number) => {
    const clamped = clampPanelHeight(h);
    setPanelHeight(clamped);
    try { localStorage.setItem(STORAGE_KEY_HEIGHT, String(clamped)); } catch { /* storage unavailable */ }
  }, []);
  // 面板下锚定：向上拖（clientY 减小）→ 变高。拖动中直接写 DOM 避免每帧 setState 重渲染。
  // 边缘跟随光标：拖顶缘向上 → 变高、向下 → 变矮，下缘始终钉死、顶缘跟随光标。
  // 与宽度同理用几何记录对侧下缘，避免面板移动后 inline top 固定导致「被拖的边钉死」。
  const onResizeHeightPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    skipSurfaceTransition();
    const el = panelElRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const handleEl = e.currentTarget as HTMLElement;
    heightDragRef.current = {
      startY: e.clientY,
      startHeight: rect.height,
      opposite: rect.bottom,
      handleEl,
    };
    handleEl.classList.add('is-dragging');
    handleEl.setPointerCapture(e.pointerId);
    document.body.classList.add('kb-resizing-v');
  }, []);
  const onResizeHeightPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const d = heightDragRef.current;
    const el = panelElRef.current;
    if (!d || !el) return;
    const h = clampPanelHeight(d.startHeight + (d.startY - e.clientY));
    el.style.height = `${h}px`;
    // over-constrained 时 top 生效：显式顶缘 = 对侧下缘 - 高 → 下缘钉死、顶缘跟随光标
    el.style.top = `${d.opposite - h}px`;
  }, []);
  const onResizeHeightPointerEnd = useCallback(() => {
    const el = panelElRef.current;
    const d = heightDragRef.current;
    heightDragRef.current = null;
    // is-dragging 是加在手柄上的（见 pointerdown），必须从同一手柄移除；面板兜底。
    d?.handleEl.classList.remove('is-dragging');
    if (el) {
      el.classList.remove('is-dragging');
      const h = clampPanelHeight(parseFloat(el.style.height) || (panelHeight ?? Math.max(window.innerHeight - 96, PANEL_HEIGHT_MIN)));
      const top = parseFloat(el.style.top);
      el.style.height = '';
      el.style.top = '';
      commitHeight(h);
      // 悬浮且面板被移动过：顶缘同步进 floatPos，避免重渲染跳回旧位置
      if (!docked && floatPos && Number.isFinite(top)) {
        const p = { left: floatPos.left, top: Math.round(top) };
        setFloatPos(p);
        try { localStorage.setItem(STORAGE_KEY_FLOAT_POS, JSON.stringify(p)); } catch { /* storage unavailable */ }
      }
    }
    document.body.classList.remove('kb-resizing-v');
  }, [panelHeight, commitHeight, docked, floatPos, setFloatPos]);
  const onResizeHeightKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const cur = panelHeight ?? Math.max(window.innerHeight - 96, PANEL_HEIGHT_MIN);
    if (e.key === 'ArrowUp') { e.preventDefault(); commitHeight(cur - 20); }
    if (e.key === 'ArrowDown') { e.preventDefault(); commitHeight(cur + 20); }
  }, [panelHeight, commitHeight]);

  // 拖拽兜底清理：任何 pointerup/pointercancel（气泡阶段，目标处理器已先跑、幂等）或窗口失焦，
  // 都清掉全部拖拽状态与 body 光标类。覆盖 pointerup 丢失的真实路径 —— 手柄 capture 被异常释放、
  // 拖动中元素被移除、OS 手势/失焦抢走指针。此前这类路径会让 body 保持 ns-resize/col-resize
  // 光标（「鼠标卡在拖拽调节状态」）。header 拖拽（moveRef）也一并清理。
  useEffect(() => {
    const endAllDrags = () => {
      dragRef.current?.handleEl.classList.remove('is-dragging');
      heightDragRef.current?.handleEl.classList.remove('is-dragging');
      // 兜底提交：指针捕获被异常释放 / pointerup 发生在窗口外 / 失焦时，handle 的
      // onPointerUp 可能不跑，这里用 dragWidthRef 提交拖拽中的宽度——否则面板停在拖拽
      // 宽度但 panelWidth 状态是旧值，下一次重渲染会跳回拖前宽度（「mouseup 后回退」）。
      // 与主路径一致：悬浮已移动的面板保持拖拽左缘（不同步清空，避免落到默认右侧位）。
      if (dragWidthRef.current != null) {
        const el = panelElRef.current;
        const w = clampPanelWidth(dragWidthRef.current);
        dragWidthRef.current = null;
        if (el) {
          el.classList.remove('is-dragging');
          el.style.width = `${w}px`;
          const left = parseFloat(el.style.left);
          const fp = floatPosRef.current;
          if (fp && Number.isFinite(left)) {
            el.style.left = `${Math.round(left)}px`;
            const p = { left: Math.round(left), top: fp.top };
            setFloatPos(p);
            try { localStorage.setItem(STORAGE_KEY_FLOAT_POS, JSON.stringify(p)); } catch { /* storage unavailable */ }
          } else {
            el.style.left = '';
          }
          commitWidth(w);
        }
      }
      dragRef.current = null;
      heightDragRef.current = null;
      moveRef.current = null;
      panelElRef.current?.classList.remove('is-dragging');
      document.body.classList.remove('kb-resizing', 'kb-resizing-v', 'kb-moving');
    };
    window.addEventListener('pointerup', endAllDrags);
    window.addEventListener('pointercancel', endAllDrags);
    window.addEventListener('blur', endAllDrags);
    return () => {
      window.removeEventListener('pointerup', endAllDrags);
      window.removeEventListener('pointercancel', endAllDrags);
      window.removeEventListener('blur', endAllDrags);
    };
  }, []);

  // ─── 形态切换（悬浮 / 停靠侧边栏） ───
  const setDockMode = useCallback((mode: 'float' | 'dock') => {
    setDockModeState(mode);
    setDockByPage((prev) => {
      const next = { ...prev, [page]: mode };
      persistDockByPage(next);
      return next;
    });
  }, [page]);
  // 清掉拖拽时手动写入的 inline left/top，把几何交还给 React / CSS 控制
  const clearInlinePos = useCallback(() => {
    const el = panelElRef.current;
    if (!el) return;
    el.style.left = '';
    el.style.top = '';
  }, []);

  /**
   * 面板头部「全屏」：面板与 `/chat` shell 是**同一块表面**（kb-chat-surface），状态切换
   * 包进一次 View Transition —— 浏览器实测「面板矩形 → 全屏矩形」两端，GPU 合成地形变 +
   * 内容交叉淡化。不再做 width 预拉伸/延时导航（旧路线要预测交接矩形，被实测否定）。
   */
  const handleEnterFullscreen = useCallback(() => {
    withSurfaceTransitionSync(() => {
      kbChatSessionsStore.setPanelOpen(false);
      navigate(CHAT_ROUTE);
    });
  }, [navigate]);
  // 按钮切换：先交还几何（含手动 inline），再切形态 —— 形变由 VT 接管（同一块表面）
  const toggleDock = useCallback(() => {
    clearInlinePos();
    withSurfaceTransitionSync(() => {
      setDockMode(dockMode === 'dock' ? 'float' : 'dock');
    });
  }, [dockMode, clearInlinePos, setDockMode]);

  // 头部拖拽：悬浮移动 / 停靠时拖离（脱离停靠跟随光标）。拖动中直接写 DOM。
  const clampMoveX = useCallback((x: number) => {
    const w = panelWidth;
    return Math.min(Math.max(Math.round(x), -(w - 80)), window.innerWidth - 80);
  }, [panelWidth]);
  const clampMoveY = useCallback((y: number) => {
    return Math.min(Math.max(Math.round(y), 8), window.innerHeight - 48);
  }, []);
  const onHeaderDragStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = panelElRef.current;
    if (!el) return false;
    skipSurfaceTransition();
    const rect = el.getBoundingClientRect();
    const grabX = e.clientX - rect.left;
    const grabY = e.clientY - rect.top;
    // 记录拖拽起点；停靠态不在 pointerdown 立即脱离——否则单击顶部空白区也会误触 dock→float。
    // 脱离在首个真实位移（onHeaderDragMove）时发生。
    moveRef.current = { grabX, grabY, fromDock: dockMode === 'dock' };
    // 拖动中禁止选中文本：header 拖动与文本预览器的文字选择冲突（用户拖顶移动时误选文档文字）
    document.body.classList.add('kb-moving');
    return true;
  }, [dockMode]);
  const onHeaderDragMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const d = moveRef.current;
    const el = panelElRef.current;
    if (!d || !el) return;
    // 停靠态首个真实位移 → 脱离停靠并让面板跟随光标（瞬时，无过渡）。
    // 单击（无位移）不触发：onHeaderDragEnd 无 left/top → moved=false → 形态不变。
    if (d.fromDock && dockMode === 'dock') {
      setDockMode('float');
      el.style.left = `${clampMoveX(e.clientX - d.grabX)}px`;
      el.style.top = `${clampMoveY(e.clientY - d.grabY)}px`;
      return;
    }
    el.style.left = `${clampMoveX(e.clientX - d.grabX)}px`;
    el.style.top = `${clampMoveY(e.clientY - d.grabY)}px`;
  }, [dockMode, setDockMode, clampMoveX, clampMoveY]);
  const onHeaderDragEnd = useCallback(() => {
    const d = moveRef.current;
    const el = panelElRef.current;
    moveRef.current = null;
    // 无论是否有有效拖拽，先移除拖动中光标/禁选中（防止中途 abort 后残留）
    document.body.classList.remove('kb-moving');
    if (!d || !el) return;
    const left = parseFloat(el.style.left);
    const top = parseFloat(el.style.top);
    const moved = Number.isFinite(left) && Number.isFinite(top);
    // 先取几何（此刻 inline 位置仍生效）再决定停靠
    const rect = el.getBoundingClientRect();
    const snapDock = !d.fromDock && moved && (window.innerWidth - rect.right) <= 8;
    // 停靠时不提交该位置（此时面板大半在屏外，提交会让之后取消停靠回到屏外）
    if (moved && !snapDock) {
      setFloatPos({ left, top });
      try { localStorage.setItem(STORAGE_KEY_FLOAT_POS, JSON.stringify({ left, top })); } catch { /* storage unavailable */ }
    }
    if (snapDock) {
      clearInlinePos(); // 停靠几何交给 --dock（right:0 / top:72）
      setDockMode('dock');
    }
  }, [clearInlinePos, setDockMode]);

  // 会话的 imperative API 与 running 状态由 App 层 Provider 持有（面板是否渲染与状态解耦）。
  const { getApi, runningMap, loadError } = useKbChatSessionApi();
  const pendingWikiRef = useRef<WikiOpOpts | null>(null);
  // 新开的 wiki 会话尚未 mount（API 未注册）时缓存待自动发送的提示词。
  // Provider 在 App 里渲染于面板**之前**，同一 commit 内 Provider 的 controller 先注册 API、
  // 面板的 effect 后执行 —— 所以下面这个 effect 跑到时 API 已就绪（今天的 registerApi 内联 flush 等价物）。
  const pendingAutoSendRef = useRef(new Map<string, string>());
  const closePendingRef = useRef<string | null>(null);
  // #1: 待关闭会话是否为 wiki 模式。wiki 关闭确认只允许「中断并关闭/取消」——
  // 杜绝「后台继续并关闭」让已移除标签的 run 逃过 anyWikiRunning 单例守卫（D3 并发写同一 vault）。
  const closePendingIsWikiRef = useRef(false);

  // 补发缓存的自动发送提示词；顺带清掉已关闭会话的悬空条目（原 unregisterApi 的 #7 守卫）。
  useEffect(() => {
    if (pendingAutoSendRef.current.size === 0) return;
    const ids = new Set(sessions.map((s) => s.id));
    for (const [id, prompt] of [...pendingAutoSendRef.current]) {
      if (!ids.has(id)) { pendingAutoSendRef.current.delete(id); continue; }
      const a = getApi(id);
      if (!a) continue;
      pendingAutoSendRef.current.delete(id);
      a.clear();
      a.send(prompt);
    }
  }, [sessions, getApi]);

  // 传给标签栏：哪些会话在运行（驱动标签上的运行指示点）
  const runningSessionIds = useMemo(
    () => new Set(Object.entries(runningMap).filter(([, v]) => v).map(([k]) => k)),
    [runningMap],
  );
  const anyWikiRunning = useMemo(
    () => sessions.some((s) => s.mode !== 'qa' && runningMap[s.id]),
    [sessions, runningMap],
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2000);
  }, []);

  // Provider 关了历史加载失败的标签 → 在这里给用户可见反馈（非取巧：面板提供 toast DOM）。
  useEffect(() => {
    if (loadError) showToast('该会话已不存在或无法加载，已关闭标签');
  }, [loadError, showToast]);

  // ─── 命令下发 ───
  const wikiPrompt = useCallback((opts: WikiOpOpts) => {
    if (opts.mode === 'build' || opts.mode === 'lint') return WIKI_PROMPTS[opts.mode];
    return WIKI_INGEST_PROMPT(opts.filePath ?? '', opts.isDirectory);
  }, []);

  const clearAndSend = useCallback(async (sessionId: string, opts: WikiOpOpts) => {
    const a = getApi(sessionId);
    if (!a) {
      // 会话刚 open、尚未 mount（API 未注册）→ 缓存提示词，registerApi 时补发
      pendingAutoSendRef.current.set(sessionId, wikiPrompt(opts));
      return;
    }
    // D3「新构建停旧构建」：先 cancel 该会话正在跑的 run（daemon 侧 DELETE /api/runs/:id，
    // 杀旧 agent 进程，杜绝新旧构建并发写 vault），再清空、再自动发送。
    // api.cancel 在无 run 时是安全的 no-op；await 确保 cancel 的收尾 setState
    // 不会覆盖随后新 run 的 running 状态。
    try {
      await a.cancel();
    } catch {
      showToast('未确认旧任务停止，暂不启动新任务。');
      return;
    }
    a.clear();
    a.send(wikiPrompt(opts));
  }, [wikiPrompt, getApi, showToast]);

  const runWikiOp = useCallback((opts: WikiOpOpts) => {
    // 1) 找/建该类型 wiki 会话标签
    let tab = sessions.find((s) => s.mode === opts.mode);
    if (!tab) {
      const res = kbChatSessionsStore.openSession({
        mode: opts.mode, title: WIKI_TITLES[opts.mode], conversationId: null, filePath: null,
      });
      if (!res.opened && res.reason === 'limit') {
        showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
        return;
      }
      tab = res.tab;
    } else {
      kbChatSessionsStore.activateSession(tab.id);
      // 已存在的 wiki 标签：重新打开可能已被收起的面板，保证点击构建/检查必有反馈
      // （手势唤起 → 包一层「同一个表面」形变：按钮长成面板）
      withSurfaceTransitionSync(() => kbChatSessionsStore.setPanelOpen(true));
    }
    if (!tab) return;
    // 2) 任意 wiki 任务在跑 → 三选一
    if (anyWikiRunning) {
      pendingWikiRef.current = opts;
      setConfirmDialog({
        show: true,
        title: '当前任务进行中',
        message: '当前有 Wiki 任务正在运行。选择如何处理：',
      });
      return;
    }
    // 3) 无冲突 → 清空 + 自动发送
    clearAndSend(tab.id, opts);
  }, [sessions, anyWikiRunning, clearAndSend, showToast]);

  // Molio 体检的「让 AI 帮我看」：总开**新** qa 会话——诊断需要干净的上下文，
  // 复用旧会话会把体检结论混进无关的对话历史里。消息先包诊断指令（与隐式触发
  // 同一条指令），agent 会先跑只读体检再回答。
  const askDoctor = useCallback((message: string) => {
    const res = kbChatSessionsStore.openSession({
      mode: 'qa', title: 'Molio 诊断', conversationId: null, filePath: null,
    });
    if (!res.opened || !res.tab) {
      showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
      return;
    }
    withSurfaceTransitionSync(() => kbChatSessionsStore.setPanelOpen(true));
    const text = wrapDiagnoseDirective(message);
    const a = getApi(res.tab.id);
    if (a) a.send(text);
    else pendingAutoSendRef.current.set(res.tab.id, text); // 标签未 mount，注册 API 时补发
  }, [getApi, showToast]);

  // ── Molio 体检弹窗（唯一实例挂本面板的 portal 层：askDoctor / runWikiOp / wiki 状态都在这里）──
  // 入口两处：KB 页听诊器按钮 + 悬浮按钮右键菜单（stores/checkupStore 的全局开合）。
  const checkupOpen = useCheckupOpen();
  // Wiki 内容检查行的可见性：弹窗打开时现查（KnowledgeBasePage 的 useKnowledge 实例不在这里，
  // 而 wiki 是否初始化只在「打开面板」这一刻有意义——一次请求换准确性，值得）。
  const [checkupWikiInitialized, setCheckupWikiInitialized] = useState(false);
  useEffect(() => {
    if (!checkupOpen || !currentVaultId) {
      setCheckupWikiInitialized(false);
      return;
    }
    let cancelled = false;
    api.getWikiStatus(currentVaultId)
      .then((s) => { if (!cancelled) setCheckupWikiInitialized(s.initialized); })
      .catch(() => { if (!cancelled) setCheckupWikiInitialized(false); });
    return () => { cancelled = true; };
  }, [checkupOpen, currentVaultId]);
  const handleCheckupWikiLint = useCallback(() => {
    setCheckupOpen(false);
    if (!currentVaultId) { showToast('请先选择知识库'); return; }
    runWikiOp({ mode: 'lint' });
  }, [currentVaultId, runWikiOp, showToast]);

  const handleConfirmDialog = useCallback(async (action: 'interrupt' | 'queue') => {
    setConfirmDialog((prev) => ({ ...prev, show: false }));
    const opts = pendingWikiRef.current;
    pendingWikiRef.current = null;
    if (!opts) return;
    if (action === 'interrupt') {
      // D3「新构建停旧构建」：中断的语义是「停掉正在跑的那个任务」，不是「停掉新任务要
      // 落地的那个 tab」。当正在跑的 tab 和用户点的新任务 tab 是不同 mode（build 在跑 +
      // 点 lint）时，只 cancel 目标 tab 会落空 → 旧 run 进程没被杀，新旧两个 wiki run
      // 并发写同一 vault（D3 hazard）。先逐个 cancel 所有真正在跑的 wiki 会话并 await，
      // 再对新目标 tab 做 clear + send。
      const running = kbChatSessionsStore.getSessions()
        .filter((s) => s.mode !== 'qa' && runningMap[s.id]);
      try {
        await Promise.all(running.map(async s => {
          const session = getApi(s.id);
          if (!session) throw new Error('会话尚未连接');
          await session.cancel();
        }));
      } catch {
        showToast('未确认旧任务停止，暂不启动新任务。');
        return;
      }
      const tab = kbChatSessionsStore.getSessions().find((s) => s.mode === opts.mode);
      if (tab) clearAndSend(tab.id, opts);
    } else {
      // 排队 → 发到正在运行的 wiki 会话
      const running = kbChatSessionsStore.getSessions()
        .find((s) => s.mode !== 'qa' && runningMap[s.id]);
      if (running) getApi(running.id)?.send(wikiPrompt(opts));
    }
  }, [clearAndSend, runningMap, wikiPrompt, getApi, showToast]);

  const openQa = useCallback((opts: { filePath: string | null; vaultId: string | null; selectedText?: string | null }) => {
    const active = kbChatSessionsStore.getActiveSession();
    if (opts.selectedText) {
      // #5: pendingSelection 只投给目标会话（活跃 qa 会话，或新建的 qa 会话），
      // 不再面板级广播给所有空会话。
      setPendingSelection(opts.selectedText);
      setPendingSelectionSessionId(active?.mode === 'qa' ? active.id : null);
    }
    if (active && active.mode === 'qa') {
      // 手势唤起（💬问答/选中文本）→ 包一层「同一个表面」形变：按钮长成面板
      withSurfaceTransitionSync(() => kbChatSessionsStore.setPanelOpen(true));
      // #4: 用户对「新选中的文件」再次 💬问答 → 把活跃 qa 会话的 @上下文指向该文件，
      // 否则 composer badge 仍显示旧文档（D7「每个会话记忆自己的文档」依然成立——
      // 显式问答动作把会话重新指向当前文件，恢复旧单会话行为）。
      // filePath 为 null（图谱/发布页、无文件入口）= 打开/继续会话，不改绑不清除——
      // 避免把一个文档会话无声降级为库级。
      if (opts.filePath) {
        kbChatSessionsStore.updateSession(active.id, {
          filePath: opts.filePath,
          vaultId: opts.vaultId ?? active.vaultId,
        });
      }
      return;
    }
    const res = kbChatSessionsStore.openSession({
      mode: 'qa', title: '新会话', conversationId: null,
      vaultId: opts.vaultId ?? undefined, filePath: opts.filePath,
    });
    if (res.opened && res.tab) {
      if (opts.selectedText) setPendingSelectionSessionId(res.tab.id);
    } else if (!res.opened && res.reason === 'limit') {
      // 创建失败（达上限）→ 放弃这次 pendingSelection，避免悬空预览
      setPendingSelection(null);
      setPendingSelectionSessionId(null);
      showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
    }
  }, [showToast]);

  // ─── 面板级事件 ───
  const handleNewSession = useCallback(() => {
    const res = kbChatSessionsStore.openSession({
      mode: 'qa', title: '新会话', conversationId: null,
      vaultId: currentVaultId ?? undefined, filePath: currentFilePath,
    });
    if (!res.opened && res.reason === 'limit') showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
  }, [currentFilePath, currentVaultId, showToast]);

  const handleCloseTab = useCallback((id: string) => {
    if (runningMap[id]) {
      closePendingRef.current = id;
      // #1: 记录被关闭会话的模式 —— wiki 模式只允许「中断并关闭/取消」。
      closePendingIsWikiRef.current =
        kbChatSessionsStore.getSessions().find((s) => s.id === id)?.mode !== 'qa';
      setClosePendingOpen(true);
      return;
    }
    kbChatSessionsStore.closeSession(id);
  }, [runningMap]);

  const handleCloseConfirm = useCallback(async (interrupt: boolean) => {
    const id = closePendingRef.current;
    closePendingRef.current = null;
    closePendingIsWikiRef.current = false;
    setClosePendingOpen(false);
    if (!id) return;
    if (interrupt) {
      try { await getApi(id)?.cancel(); }
      catch { showToast('未确认任务停止，已保留会话。'); return; }
    }
    kbChatSessionsStore.closeSession(id);
  }, [getApi, showToast]);

  const handleOpenConversation = useCallback((conversationId: string) => {
    const active = kbChatSessionsStore.getActiveSession();
    const activeRunning = active ? runningMap[active.id] : false;
    if (activeRunning) {
      // 运行中会话禁止就地切换 —— 开新标签保留直播中的会话（切历史不中断回复）。
      // openSession 已按 conversationId 去重（目标会话已在其他标签 → 激活，不重复建标签）；
      // 新建标签 mount 时自动从 DB 加载 + 恢复活跃 run。
      const res = kbChatSessionsStore.openSession({
        mode: 'qa', title: '加载中…', conversationId, filePath: null,
      });
      if (!res.opened && res.reason === 'limit') {
        showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
      }
      return;
    }
    const res = kbChatSessionsStore.openConversation(conversationId);
    if (res.reason === 'limit') {
      showToast(`已达 ${MAX_CHAT_SESSIONS} 个会话标签上限`);
      return;
    }
    // 就地切换（不新建标签）：store 已更新活动会话的 conversationId，这里触发它真正加载
    if (res.switched && res.tab) {
      getApi(res.tab.id)?.loadConversation?.(conversationId);
    }
  }, [runningMap, showToast, getApi]);

  // conversation 被删除后的按标签收敛：清空任何正加载它的标签（不关闭标签）。
  const resetConversations = useCallback((ids: string[]) => {
    const idSet = new Set(ids);
    for (const s of kbChatSessionsStore.getSessions()) {
      if (s.conversationId && idSet.has(s.conversationId)) {
        getApi(s.id)?.clear();
      }
    }
  }, [getApi]);

  useImperativeHandle(ref, () => ({
    runWikiOp, askDoctor, openQa, openConversation: handleOpenConversation, resetConversations,
    requestCloseSession: handleCloseTab,
  }), [runWikiOp, askDoctor, openQa, handleOpenConversation, resetConversations, handleCloseTab]);

  // toast 与两个确认框（wiki 三选一 / 关闭运行中会话）：面板与「全屏态 portal」共用同一份，
  // 关闭守卫（handleCloseTab）只此一份实现。
  const overlays = (
    <>
      {toast && <div className="kb-save-toast" data-testid="kb-notice">{toast}</div>}

      {/* wiki 三选一 */}
      <ConfirmDialog
        show={confirmDialog.show}
        title={confirmDialog.title}
        message={confirmDialog.message}
        confirmLabel="中断并立即执行"
        tertiaryLabel="排队等当前完成"
        danger
        onConfirm={() => handleConfirmDialog('interrupt')}
        onTertiary={() => handleConfirmDialog('queue')}
        onCancel={() => { setConfirmDialog((p) => ({ ...p, show: false })); pendingWikiRef.current = null; }}
      />
      {/* 关闭运行中会话：qa 会话 → 中断并关闭 / 后台继续并关闭；wiki 会话 → 只有中断并关闭/取消（#1） */}
      <ConfirmDialog
        show={closePendingOpen}
        title="任务正在运行"
        message={closePendingIsWikiRef.current
          ? '关闭该会话将中断正在运行的 Wiki 任务，Wiki 任务不支持后台继续。'
          : '关闭该会话前，请选择对正在运行任务的处理：'}
        confirmLabel="中断并关闭"
        tertiaryLabel={closePendingIsWikiRef.current ? undefined : '后台继续并关闭'}
        danger
        onConfirm={() => handleCloseConfirm(true)}
        onTertiary={closePendingIsWikiRef.current ? undefined : () => handleCloseConfirm(false)}
        onCancel={() => { closePendingRef.current = null; closePendingIsWikiRef.current = false; setClosePendingOpen(false); }}
      />
      {/* Molio 体检：两个入口（KB 页听诊器按钮 + 悬浮按钮右键菜单）共享这一实例；
          放 overlays 而非面板本体——全屏路由降级时它也必须可用（入口是任意页面的）。 */}
      <CheckupDialog
        open={checkupOpen}
        onClose={() => setCheckupOpen(false)}
        wikiInitialized={checkupWikiInitialized}
        canRunAgent={!!agentId}
        onWikiLint={handleCheckupWikiLint}
        onAskDoctor={(m) => { setCheckupOpen(false); askDoctor(m); }}
      />
    </>
  );

  // **全屏态让位**（L2b 裁决）：`/chat` 由全屏 shell 渲染活动会话，面板整体不渲染任何 DOM。
  // 否则同一个会话会同时出现在两个视图 → 输入框/消息列表/删除确认条在 DOM 里都是两份
  // （`[data-testid="composer-input"]` 等定位器命中两个元素，Playwright strict mode violation），
  // 且勾选态、草稿、滚动位置这三个**跟着会话走**的东西会开始互相打架。
  //
  // 这与「真相源是否统一」无关 —— L2a 之后两态确实共用同一份状态，但**同屏双视图**本身
  // 就是错的。判据与 `App.tsx` 的两处例外共用 `isFullscreenRoute`，避免各说各话。
  // 控制器在 App 层 Provider 常驻，面板 DOM 缺席不影响后台会话存活（面板渲染已退化为纯呈现层）。
  // 用 location（与路由同步）而非 currentContext.page：后者在 effect 里更新，会有一帧的滞后窗口。
  //
  // 例外：overlay 不随面板缺席 —— 全屏页头的标签栏「关闭运行中会话」要走这里的确认框，
  // 历史加载失败 toast 也从这里出。经 portal 渲染到 body（.kb-overlay / .kb-save-toast
  // 均为 fixed 定位，宿主是谁无所谓）；这也是 L2a 时代「/chat 上提示没有宿主」的收口。
  if (isFullscreenRoute(location.pathname)) {
    return createPortal(overlays, document.body);
  }

  // 面板头部活动会话的模式标签
  return (
    <div
      ref={panelElRef}
      className={
        `floating-chat-panel` +
        (panelOpen ? '' : ' floating-chat-panel--closed') +
        (docked ? ' floating-chat-panel--dock' : '') +
        (dockKb ? ' floating-chat-panel--dock-kb' : '')
      }
      data-testid="kb-chat-panel"
      style={panelStyle}
    >
      <div
        className="floating-chat-resize-handle"
        data-testid="kb-chat-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整面板宽度"
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerEnd}
        onPointerCancel={onResizePointerEnd}
        onKeyDown={onResizeKeyDown}
      />
      <div
        className="floating-chat-resize-handle--h"
        data-testid="kb-chat-resize-handle-h"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整面板高度"
        tabIndex={0}
        onPointerDown={onResizeHeightPointerDown}
        onPointerMove={onResizeHeightPointerMove}
        onPointerUp={onResizeHeightPointerEnd}
        onPointerCancel={onResizeHeightPointerEnd}
        onKeyDown={onResizeHeightKeyDown}
      />
      <ChatSessionTabBar
        sessions={sessions}
        activeSessionId={activeSessionId}
        runningSessionIds={runningSessionIds}
        onActivate={kbChatSessionsStore.activateSession}
        onClose={handleCloseTab}
        onNewSession={handleNewSession}
        onRename={(id, title) => kbChatSessionsStore.updateSession(id, { title })}
        onOpenConversation={handleOpenConversation}
        onDeleteConversations={resetConversations}
        // 收起：不包 VT —— 出口是**启动器按钮**而非表面（见 surfaceTransition.ts 文件头），
        // 形变没有对端；硬包会空等 nextSurfaceReady 的兜底超时、再把旧快照慢慢淡出，
        // 反而顶掉面板自己的 CSS 回落动画（.floating-chat-panel--closed 160ms）。
        onClosePanel={() => kbChatSessionsStore.setPanelOpen(false)}
        // 进入全屏态：会话不变（还是当前活动标签），只是换个承载它的视图。
        // 形态交接见 handleEnterFullscreen（面板宽度拉满到内容区宽后才换页，交接无缝）。
        onEnterFullscreen={handleEnterFullscreen}
        docked={docked}
        onToggleDock={toggleDock}
        onHeaderDragStart={onHeaderDragStart}
        onHeaderDragMove={onHeaderDragMove}
        onHeaderDragEnd={onHeaderDragEnd}
      />
      <div className="file-chat-session-stack">
        {sessions.length === 0 ? (
          <div className="file-chat-sessions-empty" data-testid="kb-chat-sessions-empty">
            <div className="file-chat-empty-icon"><ChatIcon size={36} /></div>
            <p>还没有会话</p>
            <button type="button" className="kb-btn kb-btn-ghost" onClick={handleNewSession}>
              + 新建会话
            </button>
          </div>
        ) : (
          sessions.map((s) => (
            <KbChatSession
              key={s.id}
              session={s}
              // panelOpen 计入可见性：面板收起（含进全屏）时全部标签变 inactive，
              // 重开/退出全屏时从滚动记忆落位（chatScrollMemory 的恢复时机）。
              active={panelOpen && s.id === activeSessionId}
              selectedText={pendingSelectionSessionId === s.id ? pendingSelection : null}
              onSelectedTextConsumed={() => { setPendingSelection(null); setPendingSelectionSessionId(null); }}
            />
          ))
        )}
      </div>
      {overlays}
    </div>
  );
});
