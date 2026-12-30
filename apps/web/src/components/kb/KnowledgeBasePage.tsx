import { daemonFetch } from '../../api/http';
/**
 * Knowledge Base page — assembles file panel, main content, wiki chat panel, and modals.
 * Now with: workspace tab system + right-click context menu + inline rename.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { TreeNode, GraphScope } from '@molio/contracts';
import { MAX_IMPORT_FILE_SIZE } from '@molio/contracts';
import { useKnowledge } from '../../hooks/useKnowledge';
import type { ScrollIntent } from '../../hooks/useScrollMemory';
import { useKbTabs, MAX_TABS, type WorkspaceTab } from '../../hooks/useKbTabs';
import { vaultStore, useActiveVaultId, useVaultsLoaded, useVaults } from '../../stores/vaultStore';
import { installVaultRecency } from '../../stores/vaultRecency';
import { onboardingStore } from '../../stores/onboardingStore';
import { harnessMode } from '../../harnessMode';
import { useOnboardingHint } from '../../hooks/useOnboardingHint';
import { OnboardingChecklist, type RuntimeStatus } from './OnboardingChecklist';
import { kbChatSessionsStore } from '../../stores/kbChatSessionsStore';
import { navigationHistoryStore } from '../../stores/navigationHistoryStore';
import { KbFilePanel, type KbFilePanelHandle } from './KbFilePanel';
import { KbTabBar } from './KbTabBar';
import { KbMainContent } from './KbMainContent';
import type { KbChatSessionsPanelHandle } from './KbChatSessionsPanel';
import { OutlinePanel } from './OutlinePanel';
import { SearchPanel } from './SearchPanel';
import { VaultManagerModal } from './VaultManager';
import { PublishForm, type PublishFormData } from '../resources/PublishForm';
import { PUBLISH_TAB_ID, GRAPH_TAB_ID, isExternalPath } from './kb-constants';
import { GraphPage } from '../graph/GraphPage';
import { graphViewStore } from '../../stores/graphViewStore';
import { currentContextStore } from '../../stores/currentContextStore';
import { useSplitView } from '../../stores/splitViewStore';
import { useCompanionFile } from '../../hooks/useCompanionFile';
import { FilePicker } from '../FilePicker';
import { ImportModal, CoseInstallPrompt, InputDialog, ConfirmDialog } from './KbModals';
import { setCheckupOpen } from '../../stores/checkupStore';
import { ImportConflictDialog } from './ImportConflictDialog';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { useI18n } from '../../i18n';
import { api } from '../../api/client';
import { useAuthStatus } from '../../stores/authStore';
import { useMarketRole } from '../../stores/marketRoleStore';
import { BookIcon, ChatIcon, StethoscopeIcon } from '../icons';
import { openInNewWindow } from '../../utils/openWindow';
import { shouldReuseWindowOnVaultSwitch } from '../../utils/vaultSwitchWindow';

const SAMPLE_FILES = ['夜读会/活动方案.md', '夜读会/场地踏勘.md', '夜读会/会议纪要.md'] as const;

interface KnowledgeBasePageProps {
  runtimeStatus?: RuntimeStatus;
  onRetryRuntime?: () => void;
  agentId: string | null;
  /** App 层持有的悬浮面板句柄（KbChatSessionsPanel 常驻 App，ref 由 App 下发） */
  chatPanelRef?: React.RefObject<KbChatSessionsPanelHandle | null>;
}

interface UrlFileNavigation {
  focusReader?: boolean;
  keepFileTab?: boolean;
  vaultId: string;
  filePath: string;
}

function resolveUrlFileNavigation(
  searchParams: URLSearchParams,
  kb: ReturnType<typeof useKnowledge>,
): UrlFileNavigation | null {
  const filePath = searchParams.get('file');
  if (!filePath || kb.vaults.length === 0) return null;

  const vaultId = searchParams.get('vault') || kb.activeVault?.id || null;
  if (!vaultId) return null;

  return { vaultId, filePath, keepFileTab: searchParams.get('open') === 'tab' };
}

/** Summarize import errors into a human-readable string for toasts. */
function summarizeErrors(errors: Array<{ file: string; reason: string }>): string {
  const counts: Record<string, number> = {};
  for (const e of errors) {
    counts[e.reason] = (counts[e.reason] || 0) + 1;
  }
  const parts: string[] = [];
  if (counts['unsupported_format']) parts.push(`${counts['unsupported_format']} 个格式不支持`);
  if (counts['file_too_large']) parts.push(`${counts['file_too_large']} 个超过 50MB 限制`);
  if (counts['illegal_chars']) parts.push(`${counts['illegal_chars']} 个文件名含非法字符`);
  if (counts['protected_dir']) parts.push(`${counts['protected_dir']} 个目标为受保护目录`);
  if (counts['external_readonly']) parts.push(`${counts['external_readonly']} 个目标为只读的外部素材目录`);
  if (counts['rename_exhausted']) parts.push(`${counts['rename_exhausted']} 个重命名失败`);
  if (parts.length === 0) parts.push(`${errors.length} 个文件无法导入`);
  return parts.join('，');
}

/** Find a tree node by its path — searches the full (unfiltered) tree so we
 *  get the real children even when ctxMenu.node came from a filtered view. */
function findNodeByPath(tree: TreeNode[], targetPath: string): TreeNode | null {
  const stack: TreeNode[] = [...tree];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.path === targetPath) return n;
    if (n.type === 'directory' && n.children) stack.push(...n.children);
  }
  return null;
}

/** Walk the file tree to find a file whose name or path matches `needle` (case-insensitive).
 *  Wikilinks may be bare page names (`[[腾讯程序员]]`) or path-qualified (`[[写作/案例/放弃Dify爆款拆解]]`). */
function findFileByStem(nodes: TreeNode[], needle: string): string | null {
  for (const node of nodes) {
    if (node.type === 'directory' && node.children) {
      const found = findFileByStem(node.children, needle);
      if (found) return found;
    }
    if (node.type === 'file') {
      // Match against bare filename (stem only)
      const stem = node.name.replace(/\.[^.]+$/, '');
      if (stem.toLowerCase() === needle) return node.path;
      // Match against full relative path (for path-qualified wikilinks)
      const pathStem = node.path.replace(/\.[^.]+$/, '');
      if (pathStem.toLowerCase() === needle || pathStem.toLowerCase().endsWith(`/${needle}`)) return node.path;
    }
  }
  return null;
}

/** Count recursive descendants of a directory node — files and folders separately.
 *  The node itself is not counted. */
function countDescendants(node: TreeNode): { files: number; folders: number } {
  let files = 0;
  let folders = 0;
  const walk = (n: TreeNode) => {
    if (n.type === 'file') {
      files++;
    } else {
      folders++;
      n.children?.forEach(walk);
    }
  };
  node.children?.forEach(walk);
  return { files, folders };
}

/** Build a delete-confirmation message that surfaces the concrete file/folder
 *  counts inside the folder, instead of the opaque "及其所有内容". */
function buildFolderDeleteMessage(node: TreeNode, tree: TreeNode[]): string {
  const full = findNodeByPath(tree, node.path) ?? node;
  const { files, folders } = countDescendants(full);
  if (files > 0 && folders > 0) {
    return `确定删除文件夹 "${node.name}"？将一并删除 ${files} 个文件、${folders} 个子文件夹。`;
  }
  if (files > 0) {
    return `确定删除文件夹 "${node.name}"？将一并删除 ${files} 个文件。`;
  }
  if (folders > 0) {
    return `确定删除文件夹 "${node.name}"？将一并删除 ${folders} 个子文件夹。`;
  }
  return `确定删除空文件夹 "${node.name}"？`;
}

export function KnowledgeBasePage({ agentId, chatPanelRef, runtimeStatus = 'loading', onRetryRuntime }: KnowledgeBasePageProps) {
  const { t } = useI18n();
  const kb = useKnowledge();
  // tabs store 必须按「同步可用的 activeVaultId」建，而非 kb.activeVault?.id：
  // activeVaultId 在首帧就从 URL ?vault= 解析（vaultStore 模块初始化），文件树也按它
  // 加载；而 kb.activeVault = vaults.find(...)，要等 vault 列表异步拉回来才非空。去掉
  // 首屏 configLoaded 白屏 gate 后，KB 页在 vault 列表到位前就已可交互——若 store 仍按
  // activeVault?.id 建，这段窗口里 store 为 null，点文件 / 点发布的 openTab 全是空操作
  // （.kb-wtab 计数 0、发布面板打不开、非管理员联系页弹窗不触发）。改用 activeVaultId
  // 与文件树同源对齐：树可见即可交互，store 必已存在。
  const activeVaultId = useActiveVaultId();
  const tabs = useKbTabs(activeVaultId);
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  // 方案 D：面板移出 KB 页、常驻 App 层，ref 由 App 下发。这里别名成 panelRef，
  // 下方 panelRef.current?.openQa/runWikiOp 调用点一行不改。
  const panelRef = chatPanelRef ?? useRef<KbChatSessionsPanelHandle>(null);
  const [pendingUrlNav, setPendingUrlNav] = useState<UrlFileNavigation | null>(null);
  const [showOutline, setShowOutline] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  // 发布 tab 表单是否有已填内容（PublishForm 上报）——关 tab 前的放弃确认用
  const publishDirtyRef = useRef(false);

  // URL → store: the window's ?vault= is the per-window source of truth. Fresh
  // loads are handled by vaultStore module init; this catches in-app navigation
  // that carries a vault param (graph double-click, new-window clone, protocol nav).
  useEffect(() => {
    const urlVault = searchParams.get('vault');
    if (urlVault) vaultStore.setActiveVaultId(urlVault);
  }, [searchParams, setSearchParams]);

  // 最近使用：知识库页一挂载就开始记活动库的变化（切库的入口都在这一页）。
  useEffect(() => { installVaultRecency(); }, []);

  // External file navigation (?vault=A&file=B): open the file, keep ?vault=,
  // drop the transient ?file= (it is held in pendingUrlNav state).
  // 只改自己认识的参数：同一 query string 里可能还挂着别的瞬时意图
  // （如 NavRail 图谱入口的 ?panel=graph），整体替换会把它抹掉。
  useEffect(() => {
    const nav = resolveUrlFileNavigation(searchParams, kb);
    if (!nav) return;
    setPendingUrlNav(nav);
    const next = new URLSearchParams(searchParams);
    next.delete('file');
    next.delete('open');
    next.set('vault', nav.vaultId);
    setSearchParams(next, { replace: true });
  }, [searchParams, kb.vaults, kb.activeVault?.id, setSearchParams]);

  // Store → URL mirror: whenever this window's active vault changes (switch,
  // create, import, delete), reflect it into ?vault= so the URL stays an
  // accurate serialization of the window. Must come AFTER the file-nav effect.
  //
  // 同理只改 ?vault=，不整体替换 query，而且以**真实地址**（window.location）
  // 为准而非 router state：这条 effect 由 vault 列表异步到位触发，时机会落在
  // NavRail 图谱入口那次导航的 transition 中间（vault 请求被挂起、点击后才
  // 放行时尤其明显）。此时 pushState 已把 ?panel=graph 写进 history，但
  // useLocation 还停在旧地址 —— 用 useSearchParams 拼参数会把尚未消费的
  // ?panel=graph 冲掉，图谱标签再也打不开。回归见 e2e/graph.spec.ts 的
  // 「NavRail 图谱」用例（vault 请求挂起到点击之后才放行）。
  useEffect(() => {
    if (!kb.activeVault?.id) return;
    const live = new URLSearchParams(window.location.search);
    if (live.get('vault') === kb.activeVault.id) return;
    live.set('vault', kb.activeVault.id);
    setSearchParams(live, { replace: true });
  }, [kb.activeVault?.id, searchParams, setSearchParams]);

  // Handle location.state for in-app navigation (e.g., from graph double-click)
  useEffect(() => {
    const state = location.state as { openFile?: string; vaultId?: string; focusReader?: boolean } | null;
    if (!state?.openFile) return;
    if (kb.vaults.length === 0) return;

    const vaultId = state.vaultId || kb.activeVault?.id;
    if (!vaultId) return;

    setPendingUrlNav({ vaultId, filePath: state.openFile, focusReader: state.focusReader });
    vaultStore.setActiveVaultId(vaultId);
    // Clear state to prevent re-processing on re-renders
    navigate('.', { replace: true, state: {} });
  }, [location.state, kb.vaults, kb.activeVault?.id, navigate]);

  // Context menu state
  const [ctxMenu, setCtxMenu] = useState<{ node: TreeNode | null; x: number; y: number } | null>(null);

  // Inline rename state
  const [renamingPath, setRenamingPath] = useState<string | null>(null);

  // Save toast state
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const saveToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Ref to KbFilePanel for imperative "reveal path" calls (post-move locate).
  const filePanelRef = useRef<KbFilePanelHandle>(null);

  // Input dialog state (replaces window.prompt)
  const [inputDialog, setInputDialog] = useState<{
    show: boolean;
    title: string;
    label: string;
    defaultValue: string;
    placeholder?: string;
    confirmLabel?: string;
    onConfirm: (value: string) => void;
  }>({ show: false, title: '', label: '', defaultValue: '', onConfirm: () => {} });

  // Confirm dialog state (replaces window.confirm)
  const [confirmDialog, setConfirmDialog] = useState<{
    show: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    tertiaryLabel?: string;
    onTertiary?: () => void;
    danger?: boolean;
    onConfirm: () => void;
  }>({ show: false, title: '', message: '', onConfirm: () => {} });

  // 注：切库不再清空会话的 @文件上下文 —— 会话标签按库隔离（见 kbChatSessionsStore），
  // 别的库的会话只是被隐藏（切回来原样恢复），它绑定的文档在自己的库里依然有效。
  // 清掉反而让用户切回来时丢了绑定的文档。

  // wiki 任务完成 → 刷新文件树（方案 D：onWikiComplete 改 store 事件总线，KB 页挂载时订阅）
  useEffect(() => {
    const unsub = kbChatSessionsStore.subscribeWikiComplete(() => { void kb.refreshTree(); });
    return unsub;
  }, [kb.refreshTree]);

  // ─── 外部素材根（只读挂载）是否存在的开关 ───
  //
  // `external/` 这个名字本身没有特殊性：没有挂载的 vault 里它就是个普通文件夹，
  // 必须和本特性引入前完全一样（可写）。所以只读判定统一以「本 vault 有 ≥1 个
  // 已注册 root」为前提，由页面取一次并往下传，树里不重复请求。
  // 取不到挂载列表时不把内容降级为只读（fail-open）：真正的写入边界在 daemon，
  // 而「没有挂载的 vault 行为不变」是硬契约。
  const [hasExternalRoots, setHasExternalRoots] = useState(false);
  const externalRootsReqRef = useRef(0);
  const refreshExternalRoots = useCallback(async () => {
    const vaultId = kb.activeVault?.id;
    const req = ++externalRootsReqRef.current;
    if (!vaultId) {
      setHasExternalRoots(false);
      return;
    }
    try {
      const roots = await api.listExternalRoots(vaultId);
      if (req === externalRootsReqRef.current) setHasExternalRoots(roots.length > 0);
    } catch {
      if (req === externalRootsReqRef.current) setHasExternalRoots(false);
    }
  }, [kb.activeVault?.id]);

  // 切库时重新判定；挂载/解除挂载走 VaultActionPanel 的 onChanged 回调。
  useEffect(() => {
    void refreshExternalRoots();
  }, [refreshExternalRoots]);

  // 挂载变化后既要刷新树（新增/移除 external/<label>），也要重新判定只读开关。
  const handleExternalRootsChanged = useCallback(() => {
    void kb.refreshTree();
    void refreshExternalRoots();
  }, [kb.refreshTree, refreshExternalRoots]);

  // Import conflict dialog state
  const [conflictDialog, setConflictDialog] = useState<{
    show: boolean;
    conflicts: Array<{ file: string }>;
  }>({ show: false, conflicts: [] });

  // Pending import files for conflict retry (replaces fragile `as any` function-property hack)
  const pendingImportRef = useRef<{ files: File[]; targetDir: string; oversizedCount: number } | null>(null);

  // ─── Save toast helper (used by file selection and other callbacks) ───

  const showToast = useCallback((msg: string) => {
    if (saveToastTimer.current) clearTimeout(saveToastTimer.current);
    setSaveToast(msg);
    saveToastTimer.current = setTimeout(() => setSaveToast(null), 2000);
  }, []);

  const openKnowledgeAction = useCallback((
    mode: 'ask' | 'build' | 'lint' | 'ingest',
    context: { filePath?: string; selectedText?: string; isDirectory?: boolean } = {},
  ) => {
    if (harnessMode) {
      if (!kb.activeVault) return;
      const open = window.__electron__?.openKnowledgeConversation;
      const parentOrigin = window.location.ancestorOrigins?.[0] || (document.referrer && new URL(document.referrer).origin);
      if (!open && window.parent !== window && parentOrigin && parentOrigin !== 'null') {
        const vaultId = kb.activeVault.id;
        void (async () => {
          let attachment: File | undefined;
          if (mode === 'ask' && context.filePath && !context.isDirectory) {
            const response = await daemonFetch(api.rawFileUrl(vaultId, context.filePath));
            if (!response.ok) throw new Error('无法读取当前笔记');
            const blob = await response.blob();
            attachment = new File([blob], context.filePath.split('/').pop()!, { type: blob.type });
          }
          window.parent.postMessage({ type: 'molio-draft', context: { mode, vaultId, ...context }, attachment }, parentOrigin);
        })().catch(error => showToast(error.message || '无法添加笔记附件'));
        return;
      }
      if (!open) {
        showToast('请在 DSH 中打开 Molio 插件');
        return;
      }
      void open({ mode, vaultId: kb.activeVault.id, vaultPath: kb.activeVault.path, ...context })
        .catch((error: Error) => showToast(error.message || '无法打开知识库对话'));
    } else if (mode === 'ask') {
      // 沿用 v1 的 import 键记录资料选择，保留老用户进度。
      if (context.filePath && kb.activeVault && !kb.activeVault.pathMissing) {
        onboardingStore.markOpenOrImport();
        onboardingStore.markImport();
      }
      panelRef.current?.openQa({
        vaultId: kb.activeVault?.id ?? null, filePath: context.filePath ?? null, selectedText: context.selectedText ?? null,
      });
    } else if (kb.activeVault && agentId) {
      panelRef.current?.runWikiOp({ mode, ...context });
    }
  }, [kb.activeVault, agentId, panelRef, showToast]);

  const handleOpenQa = useCallback(() => {
    const hideFile = tabs.activeTabId === GRAPH_TAB_ID || tabs.activeTabId === PUBLISH_TAB_ID;
    openKnowledgeAction('ask', !hideFile && kb.selectedFile ? { filePath: kb.selectedFile } : {});
  }, [tabs.activeTabId, kb.selectedFile, openKnowledgeAction]);

  const handleAskAboutSelection = useCallback((selectedText: string) => {
    if (kb.selectedFile) openKnowledgeAction('ask', { filePath: kb.selectedFile, selectedText });
  }, [kb.selectedFile, openKnowledgeAction]);

  /** 显式刷新目录树（右键「刷新目录」/ 错误条「重试」）：成功失败都给反馈。 */
  const handleRefreshTree = useCallback(async () => {
    const ok = await kb.refreshTree();
    showToast(ok ? '目录已刷新' : '刷新目录失败，请重试');
  }, [kb.refreshTree, showToast]);

  const vaultsLoaded = useVaultsLoaded();
  // 计数必须与「已取回」标志取自同一个 store 快照：`kb.vaults` 是 useKnowledge 的
  // 本地 state，它的提交可能晚于 vaultStore 的 emit 一帧——用它会读到「已加载但空」，
  // 对着老用户错误激活引导（init 幂等，写一次 active 就再也回不去 done）。
  const storeVaults = useVaults();

  const usableVault = !!kb.activeVault && !kb.activeVault.pathMissing;
  const currentNote = tabs.activeTabId !== GRAPH_TAB_ID && tabs.activeTabId !== PUBLISH_TAB_ID
    && !!kb.selectedFile && !kb.fileLoadError;
  const onboardingHint = useOnboardingHint();
  // 旧版、定制版或用户改过的示例库未必含有这组材料。只认入口中的链接和当前库实际存在的文件。
  const entry = kb.fileContent;
  const hasSampleFiles = !!onboardingHint && currentNote && kb.selectedFile === '开始使用.md'
    && entry?.path === kb.selectedFile && kb.treeVaultId === kb.activeVault?.id
    && SAMPLE_FILES.every(path => entry.content.includes(`[[${path.slice(0, -3)}]]`)
      && findNodeByPath(kb.tree, path)?.type === 'file');

  // 只在库列表首次取回时初始化：0 库 → 激活，老用户 → 直接 done。
  useEffect(() => {
    if (harnessMode || !vaultsLoaded) return;
    onboardingStore.init(storeVaults.length);
  }, [vaultsLoaded, storeVaults.length]);

  // 步骤 1：已选择且文件夹可用。
  useEffect(() => {
    if (usableVault) onboardingStore.markVault();
  }, [usableVault, kb.activeVault?.id]);

  const [creatingSampleVault, setCreatingSampleVault] = useState(false);

  const handleCreateSampleVault = useCallback(async () => {
    if (creatingSampleVault) return;
    setCreatingSampleVault(true);
    try {
      const result = await api.createSampleVault();
      // 示例库按钮只出现在零库欢迎页，这条路径本身就是「全新安装」。必须在这里
      // 就先声明激活态：首屏库列表请求失败过的话（vaultsLoaded 一直 false），
      // 建库后的这次刷新才是第一次成功加载，按库数初始化会得到 1 → 直接写死
      // done，checklist 永远不出现。init 对已有状态是 no-op，不会覆盖进度。
      onboardingStore.init(0);
      await kb.refreshVaults();
      vaultStore.setActiveVaultId(result.vault.id);
      navigate(
        `/knowledge?vault=${encodeURIComponent(result.vault.id)}&file=${encodeURIComponent(result.entryFile)}`,
      );
    } catch (err) {
      showToast(t('kb.sampleVaultCreateFailed', {
        error: err instanceof Error ? err.message : t('kb.connectionFailed'),
      }));
    } finally {
      setCreatingSampleVault(false);
    }
  }, [creatingSampleVault, kb.refreshVaults, navigate, showToast, t]);

  // ─── Tab-aware file selection ───

  /**
   * If the current document has unsaved edits, prompt before switching files;
   * otherwise run `action` immediately. Guards tab-switch / file-open paths so
   * multi-tab navigation doesn't silently discard edits.
   */
  const runOrConfirmDiscard = useCallback((action: () => void) => {
    if (kb.editedContent === null) {
      action();
      return;
    }
    setConfirmDialog({
      show: true,
      title: '放弃未保存的修改？',
      message: '当前文档有未保存的修改，切换后将丢弃这些修改。',
      confirmLabel: '放弃修改并切换',
      danger: true,
      onConfirm: () => {
        setConfirmDialog((prev) => ({ ...prev, show: false }));
        action();
      },
    });
  }, [kb.editedContent]);

  /**
   * 本次导航的滚动落位意图（见 useScrollMemory 的 ScrollIntent）。每个会切换
   * 「当前阅读文档」的入口都必须在调 kb.selectFile **之前同步写入**它，hook 在
   * 文档 key 变化的那次 effect 里读（用 ref 而非 state 的原因见该 hook 约束 5）。
   * 缺省 'restore' 只影响「谁都没写」的意外路径：无记录时它同样回顶，安全。
   */
  const scrollIntentRef = useRef<ScrollIntent>('restore');

  /**
   * 副格（对照）的落位意图，与主格分开：复用一个 ref 会让「上一次主格导航的
   * 意图」泄漏到副格下一次换文档上（副格换文档不经过主格的任何回调）。
   * 副格只有「选一篇文件放进来」这一个入口（它没有导航历史，也就没有「回到刚才
   * 那篇」的诉求），所以恒定 fresh = 放进来就从顶部开始读。
   */
  const companionScrollIntentRef = useRef<ScrollIntent>('fresh');

  /**
   * Open a file by loading it into the CURRENT tab (recycle), unless that tab
   * is pinned (exempt) or a special tab (publish) — in which case it opens in a
   * fresh tab. A file already open just activates its tab. Never grows the tab
   * count from browsing alone. Prompts before switching away from unsaved edits.
   *
   * `opts.intent` 覆盖「换文档」时的滚动落位语义（缺省 fresh = 回顶）：只有
   * 前进/后退这类「回到刚才那篇」的调用才传 restore。文档已开在某个标签里
   * （走 activateTab 分支）时一律 restore——那正是「多标签切回」的主场景。
   */
  const handleSelectFile = useCallback((path: string, opts?: { intent?: ScrollIntent; keepFileTab?: boolean }) => {
    const activeTab = tabs.getActiveTab();
    const recyclable = activeTab && !activeTab.pinned && (activeTab.type === 'blank' || (activeTab.type === 'file' && !opts?.keepFileTab));
    const action = () => {
      onboardingStore.markOpenOrImport();
      const fileName = path.split('/').pop() ?? path;
      const tabId = `file:${path}`;
      const existingTab = tabs.tabs.find(t => t.id === tabId);
      if (existingTab) {
        scrollIntentRef.current = 'restore';
        tabs.activateTab(tabId);
        kb.selectFile(path);
        return;
      }
      // 换文档（回收当前标签 / 新开标签）：默认「重新开始读」。
      scrollIntentRef.current = opts?.intent ?? 'fresh';
      // Recycle the active tab in place iff it is a normal (file/blank) tab and
      // not pinned. Pinned tabs keep their document; special tabs are protected.
      if (recyclable) {
        tabs.updateTab(activeTab.id, { id: tabId, type: 'file', title: fileName, vaultId: activeVaultId ?? undefined, data: undefined, pinned: false });
        kb.selectFile(path);
        return;
      }
      const res = tabs.openTab({ id: tabId, type: 'file', title: fileName, vaultId: activeVaultId ?? undefined });
      if (!res.opened && res.reason === 'limit') {
        showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
        return;
      }
      kb.selectFile(path);
    };
    // Limit pre-check BEFORE the discard prompt: only the open-a-new-tab path
    // can grow the count, so skip the guard when we'll recycle instead.
    const tabId = `file:${path}`;
    const existingTab = tabs.tabs.find(t => t.id === tabId);
    const willGrow = !existingTab && !recyclable;
    if (willGrow && tabs.tabs.length >= MAX_TABS) {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    if (path === kb.selectedFile) {
      action();
      return;
    }
    runOrConfirmDiscard(action);
  }, [tabs, kb, runOrConfirmDiscard, showToast]);

  /** Explicitly open a file in a brand-new tab (tree right-click「在新标签页中打开」). */
  const handleOpenInNewTab = useCallback((path: string) => {
    const fileName = path.split('/').pop() ?? path;
    const tabId = `file:${path}`;
    if (tabs.tabs.some(t => t.id === tabId)) {
      scrollIntentRef.current = 'restore';
      tabs.activateTab(tabId);
      kb.selectFile(path);
      return;
    }
    if (tabs.tabs.length >= MAX_TABS) {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    const res = tabs.openTab({ id: tabId, type: 'file', title: fileName, vaultId: activeVaultId ?? undefined });
    if (!res.opened && res.reason === 'limit') {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    scrollIntentRef.current = 'fresh';
    kb.selectFile(path);
  }, [tabs, kb, showToast]);

  /** Create and activate a fresh blank tab (tab bar "+" / right-click 新建标签页). */
  const handleAddTab = useCallback(() => {
    if (tabs.tabs.length >= MAX_TABS) {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    const id = `blank:${activeVaultId ?? 'vault'}:${Math.random().toString(36).slice(2, 8)}`;
    const res = tabs.openTab({ id, type: 'blank', title: t('kb.newTab'), vaultId: activeVaultId ?? undefined });
    if (!res.opened && res.reason === 'limit') {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    kb.selectFile(null);
  }, [tabs, kb, showToast, t]);

  /** Open the graph tab: activate it if already open (per-vault singleton via
   *  the fixed GRAPH_TAB_ID), else open it. Clicking a file from the graph is a
   *  normal file open (a graph tab is never recycled, so it stays alive). */
  const openGraphTab = useCallback(() => {
    if (tabs.tabs.some((tb) => tb.id === GRAPH_TAB_ID)) {
      tabs.activateTab(GRAPH_TAB_ID);
    } else {
      const res = tabs.openTab({ id: GRAPH_TAB_ID, type: 'graph', title: t('nav.graph'), vaultId: activeVaultId ?? undefined });
      if (!res.opened && res.reason === 'limit') {
        showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      }
    }
  }, [tabs, kb, t, showToast]);

  // NavRail「图谱」入口到来：URL 带 ?panel=graph → 打开/激活图谱标签，随后去掉该参数。
  // 必须等 vault 就绪再消费 panel：tabs store 按 activeVaultId 建（useKbTabs），未就绪
  // 时 openGraphTab 是空操作。这是个一次性 effect——若它在 store 建好前就把 panel 参数
  // 删掉，图谱标签将永远打不开。activeVaultId 首帧即从 URL ?vault= 同步解析，正常不会
  // 命中空窗；仍保留 !activeVaultId 守卫（无任何 vault 时），待其变化后本 effect 重跑。
  useEffect(() => {
    if (searchParams.get('panel') !== 'graph') return;
    if (!activeVaultId) return;
    setGraphTabScope(null);
    openGraphTab();
    const next = new URLSearchParams(searchParams);
    next.delete('panel');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, openGraphTab, activeVaultId]);

  // ?manage=1（仓库管理器选中别的仓库时，新窗口带上的参数）：等 vault 解析出来
  // 就自动打开管理器 —— 右栏此时即该仓库的外部素材根设置。随后去掉参数，刷新或
  // 克隆这个 URL 时不再弹。与上面 ?panel=graph 同一个「参数即一次性意图」套路。
  useEffect(() => {
    if (searchParams.get('manage') !== '1') return;
    if (!kb.activeVault?.id) return; // 右栏要有作用域，先等 vault 就绪
    kb.setShowVaultSwitcher(true);
    const next = new URLSearchParams(searchParams);
    next.delete('manage');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, kb.activeVault?.id, kb.setShowVaultSwitcher]);

  // ─── Navigation history: tab-scoped view history ───
  // Records the order of views the user has visited (files AND the graph tab).
  // Subscribing to activeTabId keeps it in sync with every activation (open
  // file / recycle / click a tab / activate graph; a back/forward re-activation
  // dedups against the current position).
  // back/forward re-open the target: files via handleSelectFile (activates an
  // existing tab, else recycles the current one — navigating never grows the
  // tab count, and unsaved-edit discard prompts still apply), graph via
  // openGraphTab (activates or re-opens the per-vault graph tab).
  const handleSelectFileRef = useRef(handleSelectFile);
  handleSelectFileRef.current = handleSelectFile;
  const openGraphTabRef = useRef(openGraphTab);
  openGraphTabRef.current = openGraphTab;
  useEffect(() => {
    navigationHistoryStore.registerOpenFile((filePath) => {
      // 前进/后退 = 「回到刚才看过的那篇」→ 恢复阅读位置（哪怕它是被回收进当前
      // 标签的，这也区别于从树里点开同一篇）。
      handleSelectFileRef.current(filePath, { intent: 'restore' });
    });
    navigationHistoryStore.registerOpenGraph(() => {
      openGraphTabRef.current();
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const active = tabs.activeTabId;
    if (active?.startsWith('file:')) {
      navigationHistoryStore.push({ kind: 'file', path: active.slice(5) });
    } else if (active === GRAPH_TAB_ID) {
      navigationHistoryStore.push({ kind: 'graph' });
    }
  }, [tabs.activeTabId]);

  /** Navigate to a file by wikilink page name — opens in a new tab. */
  const handleNavigateToFile = useCallback((pageName: string) => {
    if (!kb.tree || !kb.treeVaultId) return;
    const needle = pageName.toLowerCase();
    const found = findFileByStem(kb.tree, needle);
    if (found) {
      handleSelectFile(found);
    }
  }, [kb.tree, kb.treeVaultId, handleSelectFile]);

  /** Switch to a tab and load its file. Prompts only when actually switching
   *  to a DIFFERENT file (切到非文件 tab / 切回同一文件不弹"放弃修改"). */
  const handleActivateTab = useCallback((tabId: string) => {
    // Clicking the already-active tab is a no-op — don't prompt.
    if (tabId === tabs.activeTabId) return;
    const targetPath = tabId.startsWith('file:') ? tabId.slice(5) : null;
    const tab = tabs.tabs.find(t => t.id === tabId);
    const willSwitchFile = targetPath !== null && kb.selectedFile !== targetPath;
    const run = () => {
      // 点标签切回一篇已经开着的文档 = 这轮交互里最该保留阅读位置的场景。
      scrollIntentRef.current = 'restore';
      tabs.activateTab(tabId);
      if (targetPath !== null) kb.selectFile(targetPath);
      else if (tab?.type === 'blank') kb.selectFile(null);
    };
    if (willSwitchFile) runOrConfirmDiscard(run);
    else run();
  }, [tabs, kb, runOrConfirmDiscard]);

  const lastDocumentTab = useRef<{ vault: typeof activeVaultId; id: string } | null>(null);
  useEffect(() => {
    if (!harnessMode) return;
    const active = tabs.tabs.find(tab => tab.id === tabs.activeTabId);
    if (active?.type === 'file' || active?.type === 'blank') {
      lastDocumentTab.current = { vault: activeVaultId, id: active.id };
    }
  }, [activeVaultId, tabs.activeTabId, tabs.tabs]);

  useEffect(() => {
    if (!harnessMode || !activeVaultId || searchParams.get('panel') !== 'files') return;
    if (tabs.activeTabId === GRAPH_TAB_ID || tabs.activeTabId === PUBLISH_TAB_ID) {
      const last = lastDocumentTab.current;
      const file = (last?.vault === activeVaultId && tabs.tabs.find(tab => tab.id === last.id))
        || tabs.tabs.find(tab => tab.type === 'file' || tab.type === 'blank');
      if (file) handleActivateTab(file.id);
      else handleAddTab();
    }
    const next = new URLSearchParams(searchParams);
    next.delete('panel');
    setSearchParams(next, { replace: true });
  }, [activeVaultId, searchParams, tabs, handleActivateTab, handleAddTab, setSearchParams]);

  /** Toggle a tab's pinned flag (double-click / right-click menu). */
  const handleTogglePin = useCallback((id: string) => {
    tabs.togglePin(id);
  }, [tabs]);

  /** Drag-to-reorder: persist the tab's new position in the workspace. */
  const handleReorderTab = useCallback((id: string, toIndex: number) => {
    tabs.moveTab(id, toIndex);
  }, [tabs]);

  /** Close a tab; if it was active, the store auto-activates an adjacent tab.
   *  publish tab 有已填内容时先弹「放弃未发布的填写」确认。 */
  const handleCloseTab = useCallback((tabId: string) => {
    const wasActive = tabs.activeTabId === tabId;
    const isPublishDirty = tabId === PUBLISH_TAB_ID && publishDirtyRef.current;
    const doClose = () => {
      if (tabId === PUBLISH_TAB_ID) publishDirtyRef.current = false;
      tabs.closeTab(tabId);
      if (!wasActive) return;
      // After close, the store has already set a new activeTabId.
      // Sync selectedFile with the newly active tab.
      const newActive = tabs.getActiveTab();
      if (newActive && newActive.id.startsWith('file:')) {
        // 关掉当前标签后落到相邻标签：那是「切回一篇已经开着的文档」→ 恢复。
        scrollIntentRef.current = 'restore';
        kb.selectFile(newActive.id.slice(5));
      } else {
        // No file tabs left — clear selection
        kb.selectFile(null);
      }
    };
    if (isPublishDirty) {
      setConfirmDialog({
        show: true,
        title: '放弃未发布的填写？',
        message: '发布表单有已填写的内容，关闭标签将丢弃这些内容。',
        confirmLabel: '放弃并关闭',
        danger: true,
        onConfirm: () => {
          setConfirmDialog((prev) => ({ ...prev, show: false }));
          doClose();
        },
      });
      return;
    }
    // Closing a non-active tab doesn't switch the viewed file — no prompt.
    if (!wasActive) {
      doClose();
      return;
    }
    runOrConfirmDiscard(doClose);
  }, [tabs, kb, runOrConfirmDiscard]);

  /** Open the tab's file in a new window (Electron IPC or browser popup). */
  const handleOpenInNewWindow = useCallback((tab: WorkspaceTab) => {
    const vaultId = kb.activeVault?.id;
    if (!vaultId) return;
    const filePath = tab.id.startsWith('file:') ? tab.id.slice(5) : undefined;
    const url = `/knowledge?vault=${vaultId}${filePath ? `&file=${encodeURIComponent(filePath)}` : ''}`;
    openInNewWindow(url);
  }, [kb.activeVault?.id]);

  /**
   * Obsidian-like vault opening from the vault manager (bottom-left vault bar):
   * if this window is ALREADY pinned to a vault (?vault= in the URL), picking a
   * DIFFERENT vault opens it in a NEW window — the current vault stays open,
   * not replaced. Only when the window is not URL-pinned yet (fresh /knowledge,
   * even if a vault is persisted/auto-selected) does the pick load in place.
   * Note: must key on the URL, not kb.activeVault — activeVault falls back to
   * the persisted default, which would wrongly treat a first-open as cross-vault.
   *
   * The new window carries `manage=1` so it comes up with the vault manager
   * already open, scoped to the picked vault: the common reason to pick a vault
   * here is to configure it (external source roots), and without the flag the
   * new window would drop the user into a bare tree, forcing them to reopen
   * the manager they just used. The flag is stripped after the first open, so
   * reloads and cloned URLs don't re-pop the modal.
   *
   * 设置「切换知识库时」=「复用当前窗口」（molio.vaultSwitchWindow='reuse'，
   * 见 utils/vaultSwitchWindow）时，跨库 pick 也走就地分支：不弹新窗、面板不
   * 收起、URL 镜像 effect 照常写回 ?vault=。显式开窗入口（tab 右键 / 新建下拉 /
   * Dock 最近菜单）不读此设置，恒新窗。
   */
  const handleVaultPick = useCallback((id: string) => {
    if (harnessMode) {
      kb.setShowVaultSwitcher(false);
      kb.selectVault(id);
      return;
    }
    const pinnedVaultId = new URLSearchParams(window.location.search).get('vault');
    const crossVault = pinnedVaultId !== null && pinnedVaultId !== id;
    if (crossVault && !shouldReuseWindowOnVaultSwitch()) {
      kb.setShowVaultSwitcher(false);
      openInNewWindow(`/knowledge?vault=${encodeURIComponent(id)}&manage=1`);
      return;
    }
    // 同库选中，以及 reuse 模式下的跨库选中：就地切换（面板不收起）。
    kb.selectVault(id);
  }, [kb.selectVault, kb.setShowVaultSwitcher]);

  // ── 知识库文件夹失效（vault.pathMissing）——引导卡的三个出口 ──
  // 排查结论（2026-12）：文件夹被移动后 Molio 曾静默呈现为空库。现在 daemon
  // 打 pathMissing 标记，面板换引导卡：重新定位（正规出口）/ 重试 / 移除记录。

  const [relocating, setRelocating] = useState(false);
  const [relocateError, setRelocateError] = useState<string | null>(null);

  const handleRelocateSubmit = useCallback(async (nextPath: string) => {
    if (!kb.activeVault) return;
    setRelocating(true);
    setRelocateError(null);
    try {
      await kb.relocateVault(kb.activeVault.id, nextPath);
    } catch (err) {
      // daemon 的拒绝原因（目标不存在 / 与其他库嵌套等）原样透给引导卡
      setRelocateError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelocating(false);
    }
  }, [kb.activeVault, kb.relocateVault]);

  const handleMissingRetry = useCallback(() => {
    // 两条都要：refreshVaults 拿新 pathMissing（用户把文件夹挪回来了），
    // refreshTree 直接重拉树内容
    void kb.refreshVaults();
    void handleRefreshTree();
  }, [kb.refreshVaults, handleRefreshTree]);

  const handleRemoveMissingVault = useCallback(() => {
    const vault = kb.activeVault;
    if (!vault) return;
    setConfirmDialog({
      show: true,
      title: t('vault.removeTitle'),
      // 失效库专用文案：通用版「文件仍保留在 {path}」在这里是失真的（旧路径已不在）
      message: t('vault.removeMissingMessage', { name: vault.name }),
      confirmLabel: t('vault.remove'),
      danger: true,
      onConfirm: () => { void kb.deleteVault(vault.id); },
    });
  }, [kb.activeVault, kb.deleteVault, t]);

  // When URL navigation resolves, open in tab. The path from external
  // navigation (assistant links, molio://, graph) may omit the extension and/or
  // wiki/ prefix, so ask the daemon to canonicalize it before opening — this
  // keeps tab title, tree highlighting, and "在目录中定位" consistent with
  // opening from the directory tree.
  useEffect(() => {
    if (!pendingUrlNav) return;
    if (kb.activeVault?.id !== pendingUrlNav.vaultId) return;
    if (kb.treeVaultId !== pendingUrlNav.vaultId) return;
    if (kb.tree.length === 0) return;

    const controller = new AbortController();
    const { vaultId, filePath } = pendingUrlNav;
    const open = (path: string) => {
      if (controller.signal.aborted) return;
      setPendingUrlNav(null);
      // The /chat exit restores a docked conversation. For an explicit reading
      // action, make room for the document without closing its session.
      if (pendingUrlNav.focusReader && window.matchMedia('(max-width: 1024px)').matches) {
        kbChatSessionsStore.setPanelOpen(false);
        filePanelRef.current?.makeRoomFor(path);
      }
      handleSelectFileRef.current(path, { keepFileTab: pendingUrlNav.keepFileTab });
    };
    api.resolveFilePath(vaultId, filePath).then(canonical => open(canonical ?? filePath), () => open(filePath));
    return () => controller.abort();
    // Opening a tab changes the selection callback. Keep that callback out of
    // the dependencies so applying navigation cannot restart its own request.
  }, [pendingUrlNav, kb.activeVault?.id, kb.treeVaultId, kb.tree]);

  // Sync: on mount & vault/tab change, restore active tab's file into selectedFile.
  // This ensures that after navigating away and back, the persisted tab state
  // is reflected in useKnowledge's selectedFile so content loads and tabs work.
  useEffect(() => {
    if (!kb.activeVault) return;
    if (!tabs.activeTabId) return;
    const activeTab = tabs.tabs.find(t => t.id === tabs.activeTabId);
    if (activeTab && activeTab.id.startsWith('file:')) {
      // Don't restore a tab that belongs to a different vault: its file path
      // likely doesn't exist in the current vault, which would surface a 404
      // (e.g. switching from vault A with `wiki/entities/墨大夫.md` open to
      // vault B that lacks that file). The vault-switch tree effect already
      // cleared selectedFile; leaving it null shows an empty state instead.
      if (activeTab.vaultId && activeTab.vaultId !== kb.activeVault.id) return;
      const path = activeTab.id.slice(5);
      if (kb.selectedFile !== path) {
        // 把「已经活着的标签」的文档补进 selectedFile（挂载 / 切 vault / 换标签）
        // ——是恢复，不是新读一篇。
        scrollIntentRef.current = 'restore';
        kb.selectFile(path);
      }
    } else if (activeTab?.type === 'blank') {
      // A blank tab has no file — clear any stale selection so the content
      // pane shows the "未选择文件" empty state instead of the previous file.
      if (kb.selectedFile !== null) kb.selectFile(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kb.activeVault?.id, tabs.activeTabId]);

  // Reactive safety net: close tabs whose file no longer exists in the active vault's tree.
  // Triggers on tree refresh (external deletes via VaultWatcher) and vault switches.
  const checkedTree = useRef<{ vaultId: string; tree: TreeNode[] } | null>(null);
  useEffect(() => {
    const av = kb.activeVault;
    if (!av || kb.treeVaultId !== av.id || kb.tree.length === 0) return;
    // A link can resolve a newly written file before the watcher delivers its
    // updated tree. An older snapshot cannot invalidate a newly opened tab.
    if (checkedTree.current?.vaultId === av.id && checkedTree.current.tree === kb.tree) return;
    checkedTree.current = { vaultId: av.id, tree: kb.tree };
    const paths = new Set<string>();
    const collect = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type === 'file') paths.add(n.path);
        if (n.children) collect(n.children);
      }
    };
    collect(kb.tree);
    // A review can move or remove the source. Keep a dirty tab alive so its
    // draft remains available even when another tab would become active.
    const dirtyId = kb.editedContent !== null ? 'file:' + kb.selectedFile : null;
    const staleIds = tabs.tabs
      .filter(t => t.id !== dirtyId)
      .filter(t => t.vaultId === av.id && t.id.startsWith('file:') && !paths.has(t.id.slice(5)))
      .map(t => t.id);
    if (staleIds.length) {
      const staleSet = new Set(staleIds);
      tabs.removeWhere(t => staleSet.has(t.id));
      if (!tabs.activeTabId) kb.selectFile(null);
    }
  }, [kb.tree, kb.treeVaultId, kb.activeVault?.id, tabs.tabs, tabs.removeWhere, kb.selectFile, kb.editedContent, kb.selectedFile]);

  // Panel resize drag handling
  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = kb.panelWidth;
    const handle = e.currentTarget as HTMLElement;
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      const newWidth = Math.min(480, Math.max(180, startWidth + delta));
      kb.setPanelWidth(newWidth);
    };

    const onUp = () => {
      handle.classList.remove('is-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, [kb.panelWidth, kb.setPanelWidth]);

  const handleBuildWiki = useCallback(() => openKnowledgeAction('build'), [openKnowledgeAction]);
  // 发布当前知识库到资源库：打开/激活页内 publish tab（store per-vault，
  // id 固定即天然单例）。要求登录；未登录挂起登录意图，登录成功后续接打开。
  const openPublishTab = useCallback((vaultId: string) => {
    const exists = tabs.tabs.some((tb) => tb.id === PUBLISH_TAB_ID);
    if (!exists && tabs.tabs.length >= MAX_TABS) {
      showToast(`已达 ${MAX_TABS} 个标签上限，请先关闭某个标签`);
      return;
    }
    publishDirtyRef.current = false; // 重开/激活时复位，防上次残留
    tabs.openTab({ id: PUBLISH_TAB_ID, type: 'publish', title: t('publish.tabTitle'), vaultId });
  }, [tabs, showToast, t]);

  // 「发布到资源库」按钮按权限显隐（2026-11-23 修正）：旧版按钮对所有人渲染、
  // 非管理员点击被分流到官网联系页——那正是「按钮很奇怪」的根源；现在未判定/
  // 非管理员**不渲染按钮**，分流 UI 永久移除。身份判定走 marketRoleStore
  // （daemon /api/market/role 本地即答，挂载自动判定）。发布管线本身不设门槛的
  // 现状不变：按钮只是管理员的管理面入口；?panel=publish 深链保留（E2E 用）。
  const auth = useAuthStatus();
  const { role: marketRole } = useMarketRole();
  const canPublishVault = auth?.loggedIn === true && marketRole === 'admin';
  const handlePublishActive = useCallback(() => {
    if (!activeVaultId) return;
    openPublishTab(activeVaultId);
  }, [activeVaultId, openPublishTab]);

  // ?panel=publish — 发布 tab 的深链入口。UI 上没有按钮了，market-community 的
  // 发布闭环 E2E 经这条深链进入发布管线；将来恢复 UI 入口时也落到 openPublishTab。
  // 与 ?panel=graph 同一个「参数即一次性意图」套路：消费即删，刷新不重放。
  useEffect(() => {
    if (searchParams.get('panel') !== 'publish') return;
    if (!activeVaultId) return;
    openPublishTab(activeVaultId);
    const next = new URLSearchParams(searchParams);
    next.delete('panel');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, openPublishTab, activeVaultId]);

  const handleIngestFile = useCallback((filePath: string, isDirectory = false) => {
    openKnowledgeAction('ingest', { filePath, isDirectory });
  }, [openKnowledgeAction]);

  // Ctrl/Cmd+F — 打开全文搜索（仅 KB 页面）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowSearch(true);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // Ctrl/Cmd+K — 打开 KB 问答（契约同 Tab 栏 💬：上下文跟随可见视图，见 handleOpenQa）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        handleOpenQa();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleOpenQa]);

  // Ctrl+L / Cmd+L — legacy 快捷键，行为同 Cmd+K
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Don't trigger when focus is in an input/textarea
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        handleOpenQa();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleOpenQa]);

  // ─── New file / folder flows (React dialogs instead of window.prompt) ───

  const handleNewFile = useCallback((parentPath?: string) => {
    if (!kb.activeVault) return;
    const prefix = parentPath ? `${parentPath}/` : '';
    setInputDialog({
      show: true,
      title: parentPath ? `在 ${parentPath} 下新建笔记` : '新建笔记',
      label: '笔记标题',
      defaultValue: '未命名笔记',
      confirmLabel: '创建',
      onConfirm: async (name) => {
        setInputDialog((prev) => ({ ...prev, show: false }));
        // Auto-append .md if user didn't include an extension
        const fileName = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.md`;
        const fullPath = `${prefix}${fileName}`;
        const title = fileName.replace(/\.md$/, '');
        const defaultContent = `# ${title}\n\n`;
        try {
          await kb.createFile(fullPath, defaultContent);
          kb.setTypesetMode(true);
        } catch (err) {
          showToast(`创建笔记失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  }, [kb.activeVault, kb.createFile, kb.setTypesetMode, showToast]);

  const handleNewFolder = useCallback((parentPath?: string) => {
    if (!kb.activeVault) return;
    const prefix = parentPath ? `${parentPath}/` : '';
    setInputDialog({
      show: true,
      title: parentPath ? `在 ${parentPath} 下新建文件夹` : '新建文件夹',
      label: '文件夹名称',
      defaultValue: '新建文件夹',
      confirmLabel: '创建',
      onConfirm: async (name) => {
        setInputDialog((prev) => ({ ...prev, show: false }));
        const fullPath = `${prefix}${name}`;
        try {
          await kb.createFolder(fullPath);
        } catch (err) {
          showToast(`创建文件夹失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  }, [kb.activeVault, kb.createFolder, showToast]);

  const handleCancelInputDialog = useCallback(() => {
    setInputDialog((prev) => ({ ...prev, show: false }));
  }, []);

  const handleCancelConfirmDialog = useCallback(() => {
    setConfirmDialog((prev) => ({ ...prev, show: false }));
  }, []);

  // ─── Context menu ───

  const handleContextMenu = useCallback((node: TreeNode, e: React.MouseEvent) => {
    setCtxMenu({ node, x: e.clientX, y: e.clientY });
  }, []);

  /** Right-click on the tree's blank area → root-level create menu. */
  const handleBlankContextMenu = useCallback((e: React.MouseEvent) => {
    setCtxMenu({ node: null, x: e.clientX, y: e.clientY });
  }, []);

  const handleCloseCtxMenu = useCallback(() => {
    setCtxMenu(null);
  }, []);

  const handleDeleteFile = useCallback(async (filePath: string) => {
    try {
      await kb.deleteFile(filePath);
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    tabs.closeTab(`file:${filePath}`);
  }, [kb, tabs, showToast]);

  const handleDeleteFolder = useCallback(async (folderPath: string) => {
    try {
      await kb.deleteFolder(folderPath);
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const prefix = `file:${folderPath}/`;
    tabs.removeWhere(t => t.vaultId === kb.activeVault?.id && t.id.startsWith(prefix));
  }, [kb, tabs, showToast]);

  // 图谱/发布/分屏状态（供 getContextMenuItems / 下方挂载与 reset effect 消费）。
  // graphTabScope 是更低处的 KBP useState；因 setGraphTabScope 为稳定 setter 且
  // getContextMenuItems 的 deps 仅含其闭包依赖，onClick 可安全引用——与声明先后无关。
  const publishTabOpen = tabs.tabs.some((tb) => tb.id === PUBLISH_TAB_ID);
  const publishActive = tabs.activeTabId === PUBLISH_TAB_ID;
  const graphTabOpen = tabs.tabs.some((tb) => tb.id === GRAPH_TAB_ID);
  const graphActive = tabs.activeTabId === GRAPH_TAB_ID;
  const split = useSplitView(kb.activeVault?.id ?? null);
  const fileMain = !publishActive && !graphActive;

  const getContextMenuItems = useCallback((): MenuItem[] => {
    if (!ctxMenu) return [];
    const { node } = ctxMenu;

    // Right-click on the tree's blank area → create at the vault root.
    if (node === null) {
      return [
        {
          label: '新建文件',
          testid: 'kb-ctx-new-file-root',
          onClick: () => handleNewFile(),
        },
        {
          label: '新建文件夹',
          testid: 'kb-ctx-new-folder-root',
          onClick: () => handleNewFolder(),
        },
        { divider: true },
        {
          label: '刷新目录',
          testid: 'kb-ctx-refresh-tree',
          onClick: () => { void handleRefreshTree(); },
        },
      ];
    }

    const items: MenuItem[] = [];

    // Mounted external sources (`external/<label>/…`) are read-only: the daemon
    // rejects any write resolving outside the vault, so never offer new /
    // rename / delete on them. Reading, asking and copy-path stay available.
    const readonly = isExternalPath(node.path, hasExternalRoots);

    if (node.type === 'file') {
      items.push({
        label: '打开',
        onClick: () => handleSelectFile(node.path),
      });
      items.push({
        label: '在新标签页中打开',
        testid: 'kb-ctx-open-in-new-tab',
        onClick: () => handleOpenInNewTab(node.path),
      });
      items.push({
        label: t('kb.ctxLocalGraph'),
        testid: 'kb-ctx-local-graph',
        onClick: () => {
          setGraphTabScope({ type: 'file', path: node.path });
          openGraphTab();
        },
      });
      items.push({ divider: true });
      items.push({
        label: t('kb.askAboutFile'),
        onClick: () => {
          handleCloseCtxMenu();
          if (kb.selectedFile !== node.path) {
            handleSelectFile(node.path);
          }
          openKnowledgeAction('ask', { filePath: node.path });
        },
      });
    } else if (!readonly) {
      // Directory: offer create file / subfolder inside
      items.push({
        label: '新建文件',
        onClick: () => handleNewFile(node.path),
      });
      items.push({
        label: '新建子文件夹',
        onClick: () => handleNewFolder(node.path),
      });
      items.push({
        label: t('kb.ctxLocalGraph'),
        testid: 'kb-ctx-local-graph',
        onClick: () => {
          setGraphTabScope({ type: 'dir', path: node.path });
          openGraphTab();
        },
      });
      items.push({ divider: true });
    }

    // System actions: open in explorer + copy absolute path
    const vaultPath = kb.activeVault?.path;
    if (vaultPath) {
      const absolutePath = `${vaultPath.replace(/[\\/]+$/, '')}/${node.path}`;

      const showInFolder = window.__electron__?.showItemInFolder;
      if (showInFolder) {
        items.push({
          label: '在资源管理器中显示',
          onClick: () => showInFolder(absolutePath),
        });
      }

      items.push({
        label: '复制路径',
        onClick: () => {
          navigator.clipboard.writeText(absolutePath);
          showToast('已复制路径');
        },
      });

      items.push({ divider: true });
    }

    if (readonly) {
      // Explain the short menu instead of silently dropping the write actions.
      items.push({
        label: '外部素材 · 只读',
        testid: 'kb-ctx-external-readonly',
        disabled: true,
        title: '挂载的外部文件夹为只读，不能新建 / 重命名 / 删除',
      });
      return items;
    }

    items.push({
      label: '重命名',
      onClick: () => setRenamingPath(node.path),
    });

    items.push({ divider: true });

    if (node.type === 'file') {
      items.push({
        label: '删除',
        danger: true,
        onClick: () => {
          setConfirmDialog({
            show: true,
            title: '删除文件',
            message: `确定删除文件 "${node.name}"？`,
            confirmLabel: '删除',
            danger: true,
            onConfirm: async () => {
              setConfirmDialog((prev) => ({ ...prev, show: false }));
              await handleDeleteFile(node.path);
            },
          });
        },
      });
    } else {
      items.push({
        label: '删除文件夹',
        danger: true,
        onClick: () => {
          setConfirmDialog({
            show: true,
            title: '删除文件夹',
            message: buildFolderDeleteMessage(node, kb.tree),
            confirmLabel: '删除',
            danger: true,
            onConfirm: async () => {
              setConfirmDialog((prev) => ({ ...prev, show: false }));
              await handleDeleteFolder(node.path);
            },
          });
        },
      });
    }

    return items;
  }, [ctxMenu, kb, hasExternalRoots, showToast, handleNewFile, handleNewFolder, handleSelectFile, handleOpenInNewTab, handleDeleteFile, handleDeleteFolder, openGraphTab, handleRefreshTree, openKnowledgeAction]);

  // ─── Inline rename ───

  const handleRenameComplete = useCallback(async (oldPath: string, newName: string) => {
    setRenamingPath(null);
    // Compute new path: same parent directory, new name
    const lastSlash = oldPath.lastIndexOf('/');
    const newPath = lastSlash >= 0 ? `${oldPath.slice(0, lastSlash + 1)}${newName}` : newName;
    if (newPath === oldPath) return;
    try {
      await kb.renameFile(oldPath, newPath);
      const newFileName = newPath.split('/').pop() ?? newPath;
      const existingTabForNewPath = tabs.tabs.find(t => t.id === `file:${newPath}`);
      if (existingTabForNewPath) tabs.closeTab(`file:${newPath}`);
      tabs.updateTab(`file:${oldPath}`, { id: `file:${newPath}`, title: newFileName, vaultId: activeVaultId ?? undefined });
    } catch (err) {
      showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [kb.renameFile, kb.activeVault?.id, tabs, showToast]);

  const handleRenameCancel = useCallback(() => {
    setRenamingPath(null);
  }, []);

  const handleMoveFile = useCallback(async (srcPath: string, destDir: string) => {
    // Read active vault from the synchronous store — the React `vaults` state
    // lags one render pass behind `vaultStore.setVaults`, so `kb.activeVault`
    // can still be null immediately after vault auto-selection even though the
    // store has the vault. Reading from the store avoids the stale closure.
    const activeVault = vaultStore.getActiveVault();
    if (!activeVault) return;
    const fileName = srcPath.split('/').pop() ?? srcPath;
    // destDir === '' means vault root — don't emit a leading '/'.
    const newPath = destDir ? `${destDir}/${fileName}` : fileName;
    const srcNode = findNodeByPath(kb.tree, srcPath);
    const isDirMove = srcNode?.type === 'directory';

    // Conflict: any entry (file or folder) already at target path.
    if (findNodeByPath(kb.tree, newPath)) {
      showToast(isDirMove ? '目标位置已存在同名文件夹' : '目标位置已存在同名文件');
      return;
    }

    try {
      await kb.renameFile(srcPath, newPath);
      if (!isDirMove) {
        // Single-file move: re-point the one tab whose id matches srcPath.
        const newFileName = newPath.split('/').pop() ?? newPath;
        const existingTabForNewPath = tabs.tabs.find(t => t.id === `file:${newPath}`);
        if (existingTabForNewPath) tabs.closeTab(`file:${newPath}`);
        tabs.updateTab(`file:${srcPath}`, { id: `file:${newPath}`, title: newFileName, vaultId: activeVault.id });
      } else {
        // Directory move: re-prefix every open tab whose id sits under srcPath/.
        const oldPrefix = `file:${srcPath}/`;
        const newPrefix = `file:${newPath}/`;
        const affectedTabs = tabs.tabs.filter(
          t => t.vaultId === activeVault.id && t.id.startsWith(oldPrefix),
        );
        for (const tab of affectedTabs) {
          const suffix = tab.id.slice(oldPrefix.length);
          const newId = `${newPrefix}${suffix}`;
          // Close any pre-existing tab at the new id (e.g. user previously
          // opened the destination path) before renaming — updateTab would
          // otherwise leave two tabs sharing the same id.
          const existing = tabs.tabs.find(t => t.id === newId && t.id !== tab.id);
          if (existing) tabs.closeTab(newId);
          tabs.updateTab(tab.id, { id: newId, vaultId: activeVault.id });
        }
      }
      // After the tree refreshes, expand ancestors of the new path + scroll the
      // node into view + briefly flash it. Delay lets VaultWatcher push the
      // updated tree to the client first.
      setTimeout(() => filePanelRef.current?.revealPath(newPath), 50);
    } catch (err) {
      showToast(`移动${isDirMove ? '文件夹' : '文件'}失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [kb.tree, kb.renameFile, tabs, showToast]);

  // 仅引导中的单文件导入跟随到新资料。重命名后的相对路径也在 imported 中。
  // 多文件不替用户选，切库后丢弃迟到的结果。
  const guideImport = useCallback((paths: string[]) => {
    const guide = onboardingStore.getState();
    if (!paths.length || guide?.status !== 'active' || activeVaultId !== vaultStore.getActiveVaultId()) return;
    onboardingStore.markOpenOrImport();
    onboardingStore.markImport();
    if (!guide.steps.ask && paths.length === 1 && paths[0]) {
      handleSelectFileRef.current(paths[0], { keepFileTab: true });
    }
  }, [activeVaultId]);

  const handleImportFiles = useCallback(async (files: File[], targetDir: string) => {
    if (!kb.activeVault) return;

    // Reject folders
    const nonFiles = Array.from(files).filter((f) => f.type === '' && f.name.indexOf('.') === -1);
    if (nonFiles.length > 0 && nonFiles.length === files.length) {
      showToast('暂不支持导入文件夹');
      return;
    }

    // Pre-flight checks — filter out files that would fail before any network request.
    const MAX_FILE_SIZE = MAX_IMPORT_FILE_SIZE;
    const oversized = Array.from(files).filter((f) => f.size > MAX_FILE_SIZE);
    const validFiles = Array.from(files).filter((f) => f.size <= MAX_FILE_SIZE);
    const preflightErrors: string[] = [];
    if (oversized.length > 0) {
      preflightErrors.push(`${oversized.length} 个文件导入失败（文件大小超过 100MB）`);
    }
    if (validFiles.length === 0) {
      showToast(preflightErrors.join('，'));
      return;
    }

    // Progress toast for large imports
    if (validFiles.length > 20) {
      showToast(`正在导入 ${validFiles.length} 个文件...`);
    }

    try {
      const result = await api.importFiles(kb.activeVault.id, validFiles, targetDir, 'ask');

      // Build a consolidated message from pre-flight + daemon errors
      const allErrors = [...preflightErrors];
      if (result.errors.length > 0) {
        allErrors.push(summarizeErrors(result.errors));
      }

      // Handle conflict response — conflicts field is separate from validation errors
      if (result.conflicts && result.conflicts.length > 0) {
        pendingImportRef.current = { files: validFiles, targetDir, oversizedCount: oversized.length };
        setConflictDialog({ show: true, conflicts: result.conflicts });
        if (allErrors.length > 0) {
          showToast(`${allErrors.join('，')}，请处理文件冲突`);
        }
        return;
      }

      // Refresh tree
      await kb.refreshTree();

      // Show result toast
      const imported = result.imported.length;
      const renamed = result.renamed.length;
      const skipped = result.skipped.length;
      guideImport(result.imported);

      const parts: string[] = [];
      if (imported > 0) parts.push(`${imported} 个文件`);
      if (renamed > 0) parts.push(`${renamed} 个已重命名以保留原文件`);
      if (skipped > 0) parts.push(`${skipped} 个已跳过`);
      if (allErrors.length > 0) parts.push(allErrors.join('，'));

      if (parts.length > 0) {
        showToast(`导入完成：${parts.join('，')}`);
      }
    } catch (err) {
      showToast(`导入失败：${err instanceof Error ? err.message : '无法连接到服务'}`);
    }
  }, [kb.activeVault, kb.refreshTree, showToast, guideImport]);

  const handleConflictContinue = useCallback(async (strategy: 'skip' | 'replace' | 'rename') => {
    setConflictDialog({ show: false, conflicts: [] });
    const pending = pendingImportRef.current;
    if (!pending || !kb.activeVault) return;
    const { files, targetDir, oversizedCount } = pending;
    pendingImportRef.current = null; // clear after reading

    try {
      const result = await api.importFiles(kb.activeVault.id, Array.from(files), targetDir ?? '', strategy);
      await kb.refreshTree();

      const imported = result.imported.length;
      const renamed = result.renamed.length;
      const skipped = result.skipped.length;
      guideImport(result.imported);

      const parts: string[] = [];
      if (imported + renamed > 0) parts.push(`成功导入 ${imported + renamed} 个文件`);
      if (skipped > 0) {
        parts.push(strategy === 'skip' ? `${skipped} 个冲突文件已跳过` : `${skipped} 个已跳过`);
      }
      // Pre-flight errors were shown in the first toast; carry forward only oversized
      // so the user sees what happened to those files too.
      if (oversizedCount > 0) parts.push(`${oversizedCount} 个超过 50MB 限制未导入`);

      if (parts.length > 0) {
        showToast(`导入完成：${parts.join('，')}`);
      }
    } catch (err) {
      showToast(`导入失败：${err instanceof Error ? err.message : '无法连接到服务'}`);
    }
  }, [kb.activeVault, kb.refreshTree, showToast, guideImport]);

  // ─── Save edited content ───

  /**
   * 当前文档是否只读（挂载的外部素材根 `external/<label>/…`，且本 vault 确实
   * 有挂载——见 refreshExternalRoots 的说明）。
   * 只读内容不给任何写入入口：编辑 / 排版 / 保存三个按钮都不渲染（KbMainContent
   * 的 `readonly`），handleSave 也在这里兜一道——daemon 的 realpath 写入边界必然
   * 拒绝这类写入，UI 不该先把按钮递出去再让用户撞报错。
   */
  const selectedFileReadonly = isExternalPath(kb.selectedFile ?? '', hasExternalRoots);

  const handleSave = useCallback(async () => {
    if (!kb.selectedFile || kb.editedContent === null) return;
    // 只读挂载：不发起写入（正常路径下按钮已隐藏，这里防漏网调用）
    if (isExternalPath(kb.selectedFile, hasExternalRoots)) return;
    try {
      await kb.saveFile(kb.selectedFile, kb.editedContent);
      showToast('已保存');
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [kb.selectedFile, kb.editedContent, kb.saveFile, hasExternalRoots, showToast]);

  const hasUnsavedChanges = kb.editedContent !== null;

  const hasVault = !!kb.activeVault;

  // 发布 tab（页内 keep-alive）：tab 存在期间 PublishForm 常驻挂载，
  // 非激活仅 CSS 隐藏 + inert，切走再切回不丢已填内容。
  const publishTabData = (tabs.tabs.find((tb) => tb.id === PUBLISH_TAB_ID)?.data ?? undefined) as PublishFormData | undefined;

  // ── 单库分屏：主格由标签栏驱动；副格由 splitViewStore 驱动 ──
  // split / publishActive / graphActive / fileMain 声明已上移到 getContextMenuItems 之前。
  // 此处仅保留后续消费。
  const companionFile = useCompanionFile(
    kb.activeVault?.id ?? null,
    split?.companion?.type === 'file' ? split.companion.filePath : null,
    kb.treeRevision,
  );
  const companionShown = !!(split?.companion && fileMain);
  const [showSplitFilePicker, setShowSplitFilePicker] = useState(false);

  // 副视图图谱（对照）简化为纯 file-scope：始终跟随主格文档的 1 跳邻域。
  // 用 useMemo 强制稳定身份——否则 JSX 内联对象每渲染新身份会使 GraphPage fetch 无限重取。
  const companionScope = useMemo<GraphScope | null>(
    () => (kb.selectedFile ? { type: 'file', path: kb.selectedFile } : null),
    [kb.selectedFile],
  );

  // 主格图谱 tab（局部知识图谱）scope：null=全量图；非空=file/dir 局部图（树右键入口）。
  const [graphTabScope, setGraphTabScope] = useState<GraphScope | null>(null);

  // 关 tab / 切 vault 复位 scope（目录路径在新 vault 无意义、避免 stale）。
  useEffect(() => { if (!graphTabOpen) setGraphTabScope(null); }, [graphTabOpen]);
  useEffect(() => setGraphTabScope(null), [kb.activeVault?.id]);

  /** 右键标签 → 分屏预设：主格切到该标签，副格按 mode 设定。幂等，永不产生第 3 格。 */
  const openSplit = useCallback((tab: WorkspaceTab, mode: 'graph' | 'file' | 'copy') => {
    if (!tab.id.startsWith('file:')) return;
    handleActivateTab(tab.id);
    if (mode === 'graph') {
      split?.setCompanion({ type: 'graph' });
    } else if (mode === 'copy') {
      // Obsidian「复制当前」：副格直接打开同一文件（只读）
      companionScrollIntentRef.current = 'fresh';
      split?.setCompanion({ type: 'file', filePath: tab.id.slice(5) });
    } else {
      setShowSplitFilePicker(true);
    }
  }, [handleActivateTab, split]);

  // 分屏分隔条拖拽：按指针在 panes 容器内的水平位置求主格占比（clamp 0.25–0.75 在 store 内）
  const mainPanesRef = useRef<HTMLDivElement>(null);
  const handleSplitDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const el = mainPanesRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
      const ratio = (ev.clientX - rect.left) / rect.width;
      split?.setRatio(ratio);
    };
    const onUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, [split]);

  // 让 NavRail「图谱」在 view 图谱标签（或副视图=图谱的分屏）时高亮；离开 KB 时复位。
  useEffect(() => {
    const graphCompanion = split?.companion?.type === 'graph';
    graphViewStore.setActive(graphActive || (!!graphCompanion && fileMain));
    return () => graphViewStore.setActive(false);
  }, [graphActive, split?.companion, fileMain]);

  // 悬浮对话上下文镜像（供面板「+ 新会话」等消费方读取）：图谱/发布面板激活时
  // 可见上下文是库而非被隐藏的文档，这里以「可见视图」为准覆盖 useKnowledge
  // 写入的 selectedFile 镜像（后者不感知标签页状态）。切换文件时两处写入同值。
  useEffect(() => {
    currentContextStore.set({
      filePath: graphActive || publishActive ? null : kb.selectedFile,
      page: 'knowledge',
      sampleFiles: hasSampleFiles ? SAMPLE_FILES : null,
    });
  }, [graphActive, publishActive, kb.selectedFile, hasSampleFiles, kb.activeVault?.id]);

  return (
    <div className="kb-shell">
      {kb.transportState !== 'open' && kb.transportState !== 'closed' && <div className="admin-stream-notice admin-kb-stream-notice" data-testid="kb-transport-status" data-state={kb.transportState} role="status">
        <span>{t(kb.transportState === 'paused' ? 'adminAccess.streamPaused' : 'adminAccess.streamReconnecting')}</span>
        <button type="button" data-testid="kb-transport-retry" disabled={kb.transportState === 'checking'} onClick={kb.retryTransport}>{t('adminAccess.retryStream')}</button>
      </div>}
      {/* File Panel */}
      <KbFilePanel
        ref={filePanelRef}
        width={kb.panelWidth}
        tree={kb.tree}
        selectedFile={kb.selectedFile}
        searchQuery={kb.searchQuery}
        vaultId={kb.activeVault?.id ?? activeVaultId}
        vaultName={kb.activeVault?.name ?? ''}
        hasExternalRoots={hasExternalRoots}
        onSearchChange={kb.setSearchQuery}
        onSelectFile={handleSelectFile}
        onNewFile={handleNewFile}
        onNewFolder={handleNewFolder}
        onVaultClick={() => kb.setShowVaultSwitcher(true)}
        onAddToWiki={hasVault ? handleIngestFile : undefined}
        onContextMenu={handleContextMenu}
        onBlankContextMenu={handleBlankContextMenu}
        renamingPath={renamingPath}
        onRenameComplete={handleRenameComplete}
        onRenameCancel={handleRenameCancel}
        onImportFiles={handleImportFiles}
        guideImport={onboardingHint === 'import' && !hasSampleFiles}
        onImportClick={usableVault ? () => kb.setShowImport(true) : undefined}
        onMoveFile={handleMoveFile}
        treeError={usableVault ? kb.treeError : null}
        onRetryTree={() => { void handleRefreshTree(); }}
        vaultPathMissing={kb.activeVault?.pathMissing === true}
        vaultPath={kb.activeVault?.path}
        relocating={relocating}
        relocateError={relocateError}
        onRelocateSubmit={(p) => { void handleRelocateSubmit(p); }}
        onRemoveMissingVault={handleRemoveMissingVault}
        onPublishVault={canPublishVault ? handlePublishActive : undefined}
      >
        <div className="kb-resize-handle" onMouseDown={handleResizeStart} />
      </KbFilePanel>

      {/* Tab Bar + Main Content */}
      <div className="kb-main-wrapper">
        {!harnessMode && <OnboardingChecklist
          hasVault={usableVault}
          hasNote={currentNote}
          hasSampleFiles={hasSampleFiles}
          runtimeStatus={runtimeStatus}
          onRetryRuntime={onRetryRuntime}
          onImport={() => kb.setShowImport(true)}
          onAsk={handleOpenQa}
          onBuildWiki={() => { void handleBuildWiki(); }}
          onOpenGraph={() => {
            // 图谱已是知识库里的标签页，没有独立的 /graph 路由。
            const q = new URLSearchParams({ panel: 'graph' });
            if (kb.activeVault) q.set('vault', kb.activeVault.id);
            navigate(`/knowledge?${q.toString()}`);
          }}
          onOpenHistory={() => navigate('/history')}
          onOpenRuntimeSettings={() => navigate('/settings?tab=runtimes')}
        />}
        <KbTabBar
          tabs={tabs.tabs}
          activeTabId={tabs.activeTabId}
          onActivate={handleActivateTab}
          onClose={handleCloseTab}
          onOpenInNewWindow={handleOpenInNewWindow}
          onSplit={openSplit}
          onAddTab={handleAddTab}
          onTogglePin={handleTogglePin}
          onReorder={handleReorderTab}
          actions={
            <>
              {/* 💬问答 — vault 级常驻入口（唯一问答入口）：有文件 = 带 @文档上下文，
                  无文件 = 库级问答。新手引导「提问」步的脉冲也长在这颗真实按钮上。 */}
              <button
                type="button"
                className={`kb-btn kb-btn-ghost${onboardingHint === 'ask' && usableVault && runtimeStatus === 'ready' ? ' kb-guide-pulse' : ''}`}
                onClick={handleOpenQa}
                disabled={!usableVault}
                title={usableVault ? t('kb.askButton') : t('kb.cmdNeedsVault')}
                data-testid="kb-btn-ask-tab"
              >
                <ChatIcon size={14} />
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-ghost"
                onClick={handleBuildWiki}
                disabled={!usableVault}
                title={kb.activeVault ? t('kb.buildWiki') : t('kb.cmdNeedsVault')}
                data-testid="kb-btn-build-wiki"
              >
                <BookIcon size={14} />
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-ghost"
                onClick={() => (harnessMode ? openKnowledgeAction('lint') : setCheckupOpen(true))}
                disabled={harnessMode && !kb.activeVault}
                title={t('kb.molioCheckup')}
                data-testid="kb-btn-lint-wiki"
              >
                <StethoscopeIcon size={14} />
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-ghost"
                onClick={() => setShowSearch(true)}
                title={`${t('kb.moreMenuSearch')} (Ctrl/Cmd+F)`}
                data-testid="kb-btn-search"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="14" height="14">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </button>
            </>
          }
        />
        <div className="kb-main-panes" ref={mainPanesRef}>
          <div
            className={`kb-pane${publishActive || graphActive ? ' kb-pane--closed' : ''}`}
            inert={publishActive || graphActive}
            aria-hidden={publishActive || graphActive || undefined}
            style={companionShown ? { right: `${(1 - (split?.ratio ?? 0.5)) * 100}%` } : undefined}
          >
            <KbMainContent
              fileContent={kb.fileContent}
              editedContent={kb.editedContent}
              fileConflict={kb.fileConflict}
              selectedFile={kb.selectedFile}
              fileLoadError={kb.fileLoadError}
              vaultId={kb.activeVault?.id ?? null}
              vaultPath={kb.activeVault?.path ?? null}
              isTypesetMode={kb.isTypesetMode && !selectedFileReadonly}
              themeConfig={kb.themeConfig}
              wikiInitialized={kb.wikiInitialized}
              hasUnsavedChanges={hasUnsavedChanges}
              onToggleTypeset={kb.toggleTypesetMode}
              onThemeConfigChange={kb.setThemeConfig}
              onContentChange={kb.setEditedContent}
              onSave={handleSave}
              onCopy={kb.copyToClipboard}
              onPublish={kb.publishToChrome}
              onBuildWiki={handleBuildWiki}
              onImport={() => kb.setShowImport(true)}
              onOpenVaultManager={() => kb.setShowVaultSwitcher(true)}
              onCreateSampleVault={() => { void handleCreateSampleVault(); }}
              creatingSampleVault={creatingSampleVault}
              hasFiles={kb.tree.length > 0}
              onAskAboutSelection={handleAskAboutSelection}
              onOpenOutline={() => setShowOutline(true)}
              blankTab={tabs.getActiveTab()?.type === 'blank'}
              onNewNote={() => handleNewFile()}
              onSearchFiles={() => setShowSearch(true)}
              onAskAboutFile={usableVault ? handleOpenQa : undefined}
              showFileName={true}
              isEditMode={kb.isEditMode && !selectedFileReadonly}
              onToggleEdit={kb.toggleEditMode}
              readonly={selectedFileReadonly}
              onForceLoad={kb.forceLoadFile}
              onCloseTab={() => {
                if (tabs.activeTabId) handleCloseTab(tabs.activeTabId);
              }}
              onNavigateToFile={handleNavigateToFile}
              scrollIntentRef={scrollIntentRef}
            />
          </div>
          {publishTabOpen && (
            <div
              className={`kb-pane${publishActive ? '' : ' kb-pane--closed'}`}
              inert={!publishActive}
              aria-hidden={!publishActive || undefined}
            >
              <PublishForm
                variant="page"
                vaultId={kb.activeVault?.id}
                vaultName={kb.activeVault?.name ?? ''}
                onClose={() => handleCloseTab(PUBLISH_TAB_ID)}
                onPublished={() => {
                  /* 资源页目录有 60s 缓存，下次进入可见更新，此处不主动刷新 */
                }}
                onDirtyChange={(d) => { publishDirtyRef.current = d; }}
                initialData={publishTabData}
                onDataChange={(data) => {
                  tabs.updateTab(PUBLISH_TAB_ID, { data: data as unknown as Record<string, unknown> });
                }}
              />
            </div>
          )}
          {graphTabOpen && (
            <div
              className={`kb-pane${graphActive ? '' : ' kb-pane--closed'}`}
              data-testid="kb-graph-pane"
              inert={!graphActive}
              aria-hidden={!graphActive || undefined}
            >
              <GraphPage
                active={graphActive}
                graphScope={graphTabScope}
                onScopeReset={() => setGraphTabScope(null)}
                revision={kb.treeRevision}
              />
            </div>
          )}
          {/* 副视图（单库分屏右格）：companion 存在期间 keep-alive 常驻挂载；
              主视图切到图谱/发布时整幅显示、副格隐藏（GraphPage 引擎经 active=false 暂停） */}
          {split?.companion && (
            <>
              {companionShown && (
                <div
                  className="kb-split-divider"
                  data-testid="kb-split-divider"
                  onMouseDown={handleSplitDragStart}
                  style={{ left: `calc(${(split?.ratio ?? 0.5) * 100}% - 3px)` }}
                />
              )}
              <div
                className={`kb-pane kb-pane--companion${companionShown ? '' : ' kb-pane--closed'}`}
              data-testid="kb-companion-pane"
              inert={!companionShown}
              aria-hidden={!companionShown || undefined}
              style={{ left: `${(split?.ratio ?? 0.5) * 100}%` }}
            >
              {split.companion.type === 'graph' ? (
                <GraphPage
                  companion
                  active={companionShown}
                  onCloseCompanion={() => split.setCompanion(null)}
                  graphScope={companionScope}
                  revision={kb.treeRevision}
                />
              ) : (
                <KbMainContent
                  companion
                  onCloseCompanion={() => split.setCompanion(null)}
                  fileContent={companionFile.fileContent}
                  fileLoadError={companionFile.error}
                  selectedFile={split.companion.filePath}
                  vaultId={kb.activeVault?.id ?? null}
                  vaultPath={kb.activeVault?.path ?? null}
                  isTypesetMode={false}
                  themeConfig={kb.themeConfig}
                  wikiInitialized={kb.wikiInitialized}
                  onToggleTypeset={() => {}}
                  onThemeConfigChange={() => {}}
                  onContentChange={() => {}}
                  onCopy={() => {}}
                  onPublish={() => {}}
                  onBuildWiki={handleBuildWiki}
                  showFileName={true}
                  onNavigateToFile={handleNavigateToFile}
                  scrollIntentRef={companionScrollIntentRef}
                />
              )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Outline Panel */}
      {showOutline && (
        <OutlinePanel
          content={kb.fileContent?.content ?? ''}
          onClose={() => setShowOutline(false)}
        />
      )}

      {/* Full-text Search Panel */}
      {showSearch && kb.activeVault?.id && (
        <SearchPanel
          vaultId={kb.activeVault.id}
          onOpenFile={(p) => {
            setShowSearch(false);
            handleSelectFile(p);
          }}
          onClose={() => setShowSearch(false)}
        />
      )}

      {/* 文件对照：选副格文件 */}
      {showSplitFilePicker && kb.activeVault && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.25)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
          onClick={() => setShowSplitFilePicker(false)}
        >
          <div className="kb-split-file-picker" onClick={(e) => e.stopPropagation()}>
            <FilePicker
              vaultId={kb.activeVault.id}
              filterText=""
              onSelect={(p) => {
                setShowSplitFilePicker(false);
                companionScrollIntentRef.current = 'fresh';
                split?.setCompanion({ type: 'file', filePath: p });
              }}
              onClose={() => setShowSplitFilePicker(false)}
            />
          </div>
        </div>
      )}

      {/* Vault Manager Modal */}
      <VaultManagerModal
        show={kb.showVaultSwitcher}
        vaults={kb.vaults}
        activeVaultId={kb.activeVault?.id ?? null}
        onClose={() => kb.setShowVaultSwitcher(false)}
        onSelect={handleVaultPick}
        onCreate={kb.createVault}
        onOpen={kb.openVault}
        onDelete={kb.deleteVault}
        onExternalRootsChanged={handleExternalRootsChanged}
        missingVaultPath={kb.activeVault?.pathMissing === true ? kb.activeVault?.path ?? null : null}
        relocating={relocating}
        relocateError={relocateError}
        onRelocateSubmit={(p) => { void handleRelocateSubmit(p); }}
        onRetryMissingVault={handleMissingRetry}
        onRemoveMissingVault={handleRemoveMissingVault}
      />

      {/* Import modal */}
      <ImportModal
        show={kb.showImport}
        vaultName={kb.activeVault?.name ?? ''}
        vaultId={kb.activeVault?.id ?? ''}
        onClose={() => kb.setShowImport(false)}
        onImportComplete={(result, importFiles, targetDir, oversizedCount = 0) => {
          void kb.refreshTree();

          // Build pre-flight errors so they can be merged into toasts
          const preflightErrors: string[] = [];
          if (oversizedCount > 0) preflightErrors.push(`${oversizedCount} 个超过 50MB 限制`);

          // Check for conflicts — uses separate conflicts field (not mixed with errors)
          if (result.conflicts && result.conflicts.length > 0) {
            pendingImportRef.current = { files: importFiles, targetDir, oversizedCount };
            setConflictDialog({ show: true, conflicts: result.conflicts });
            const allErrors = [...preflightErrors];
            if (result.errors.length > 0) allErrors.push(summarizeErrors(result.errors));
            if (allErrors.length > 0) {
              showToast(`${allErrors.join('，')}，请处理文件冲突`);
            }
            return;
          }

          const imported = result.imported.length;
          const renamed = result.renamed.length;
          const skipped = result.skipped.length;
          guideImport(result.imported);
          const parts: string[] = [];
          if (imported + renamed > 0) parts.push(`成功导入 ${imported + renamed} 个文件`);
          if (skipped > 0) parts.push(`${skipped} 个已跳过`);
          if (preflightErrors.length > 0) parts.push(preflightErrors.join('，'));
          if (result.errors.length > 0) parts.push(summarizeErrors(result.errors));
          if (parts.length > 0) {
            showToast(`导入完成：${parts.join('，')}`);
          }
        }}
      />

      {/* Import conflict dialog */}
      <ImportConflictDialog
        show={conflictDialog.show}
        conflicts={conflictDialog.conflicts}
        onCancel={() => { setConflictDialog({ show: false, conflicts: [] }); pendingImportRef.current = null; }}
        onContinue={handleConflictContinue}
      />

      {/* COSE extension install prompt */}
      <CoseInstallPrompt
        show={kb.showCoseInstallPrompt}
        onClose={() => kb.setShowCoseInstallPrompt(false)}
      />

      {/* Molio 体检弹窗实例在 KbChatSessionsPanel 的 portal 层（悬浮按钮右键菜单共享同一实例），
          这里听诊器按钮只写全局开合 */}

      {/* Context menu */}
      {ctxMenu && (
        <ContextMenu
          items={getContextMenuItems()}
          position={{ x: ctxMenu.x, y: ctxMenu.y }}
          onClose={handleCloseCtxMenu}
        />
      )}

      {/* Save toast */}
      {saveToast && (
        <div className="kb-save-toast" data-testid="kb-notice">{saveToast}</div>
      )}

      {/* Input dialog (replaces window.prompt) */}
      <InputDialog
        show={inputDialog.show}
        title={inputDialog.title}
        label={inputDialog.label}
        defaultValue={inputDialog.defaultValue}
        placeholder={inputDialog.placeholder}
        confirmLabel={inputDialog.confirmLabel}
        onConfirm={inputDialog.onConfirm}
        onCancel={handleCancelInputDialog}
      />

      {/* Confirm dialog (replaces window.confirm) */}
      <ConfirmDialog
        show={confirmDialog.show}
        title={confirmDialog.title}
        message={confirmDialog.message}
        confirmLabel={confirmDialog.confirmLabel}
        tertiaryLabel={confirmDialog.tertiaryLabel}
        onTertiary={confirmDialog.onTertiary}
        danger={confirmDialog.danger}
        onConfirm={confirmDialog.onConfirm}
        onCancel={handleCancelConfirmDialog}
      />
    </div>
  );
}
