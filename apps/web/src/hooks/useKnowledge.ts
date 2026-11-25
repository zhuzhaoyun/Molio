import { openManagedEvents, type ManagedTransportState, type ManagedEventSubscription } from '../api/managed-events';
import { accessController } from '../access/runtime';
/**
 * Knowledge Base state management hook.
 * Manages vaults, file tree, file content, and UI state.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { Vault, TreeNode, FileContent, KbHistoryEntry } from '@molio/contracts';
import { api } from '../api/client';
import type { ThemeConfig } from '../components/kb/MdStylePanel';
import { defaultThemeConfig } from '../components/kb/MdStylePanel';
import { copyHtml } from '@molio/doocs-md/shared/utils/clipboard';
import { FRONTMATTER_BLOCK_RE } from '@molio/doocs-md/src/renderer/renderer-impl';
import { vaultStore, useActiveVaultId } from '../stores/vaultStore';
import { currentContextStore } from '../stores/currentContextStore';
import { normalizeEmbedTarget, preprocessLocalImages } from '../utils/kbImage';

const FILE_LOAD_RETRY_MS = 600;

/* [MOLIO] Convert [[wikilink]] to navigable anchor tags that work via
 * the browser's native <a href> — no JavaScript click handler needed.
 *
 * [[path]] → <a class="kb-wiki-link" href="/knowledge?vault=X&file=...">path</a>
 * [[path|display]] → <a class="kb-wiki-link" href="/knowledge?vault=X&file=...">display</a>
 * Skip directory paths (ending with /) — they are not files.
 *
 * When vaultId is provided, the href points to the full KB navigation URL
 * so clicking the link triggers a normal browser page load.
 * Without vaultId, generates an inert anchor (for contexts where vault isn't known).
 *
 * Note: doocs/md's link renderer suppresses links where href === text
 * (renderer-impl.ts:398-399), so we CANNOT use standard markdown [text](path) syntax.
 */
export function preprocessWikiLinks(markdown: string, vaultId?: string): string {
  const maybeHref = (path: string): string => {
    if (!vaultId) return '';
    const encoded = encodeURIComponent(path).replace(/%2F/g, '/');
    return ` href="/knowledge?vault=${encodeURIComponent(vaultId)}&file=${encoded}"`;
  };

  // [[path|display]] → raw anchor with href
  let result = markdown.replace(
    /\[\[([^\]|]+)\|([^\]]+)\]\]/g,
    (_m: string, path: string, display: string) => {
      if (path.endsWith('/')) return display;
      const safePath = path.trim().replace(/"/g, '&quot;');
      return `<a class="kb-wiki-link"${maybeHref(path.trim())} data-file-path="${safePath}">${display}</a>`;
    },
  );
  // [[path]] → raw anchor with href
  result = result.replace(
    /\[\[([^\]]+)\]\]/g,
    (_m: string, path: string) => {
      if (path.endsWith('/')) return path;
      const safePath = path.trim().replace(/"/g, '&quot;');
      return `<a class="kb-wiki-link"${maybeHref(path.trim())} data-file-path="${safePath}">${path}</a>`;
    },
  );
  return result;
}

/* [MOLIO] Convert ![[...]] wiki embed syntax to standard markdown image syntax */
export function preprocessWikiEmbeds(markdown: string, vaultId: string): string {
  // ![[image.png|300x200]] → ![image.png|300x200](raw-url)
  return markdown.replace(
    /!\[\[([^\]|]+)(?:\|(\d+)(?:x(\d+))?)?\]\]/g,
    (_m, file: string, w?: string, h?: string) => {
      const size = w ? (h ? `|${w}x${h}` : `|${w}`) : '';
      const encoded = encodeURIComponent(normalizeEmbedTarget(file));
      const baseUrl = window.location.origin;
      return `![${file}${size}](${baseUrl}/api/knowledge/vaults/${vaultId}/raw/${encoded})`;
    },
  );
}

/* [MOLIO] Route external images/videos from anti-hotlinking hosts through daemon proxy */
export function proxyExternalImages(markdown: string): string {
  const proxyBase = `${window.location.origin}/api/proxy/image?url=`;

  function cleanAndEncode(rawUrl: string): string {
    // Decode HTML entities (&amp; → &) before encoding for the proxy
    const decoded = rawUrl.replace(/&amp;/g, '&');
    return encodeURIComponent(decoded);
  }

  // Markdown images: ![alt](url) on proxied hosts
  let result = markdown.replace(
    /!\[([^\]]*)\]\((https?:\/\/(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn|mpvideo\.qpic\.cn)[^)]+)\)/g,
    (_m, alt: string, url: string) =>
      `![${alt}](${proxyBase}${cleanAndEncode(url)})`,
  );

  // Raw HTML <video src="..."> or <source src="...">
  result = result.replace(
    /(<(?:video|source)\s[^>]*?)src="(https?:\/\/(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn|mpvideo\.qpic\.cn)[^"]*)"/g,
    (_m, prefix: string, url: string) =>
      `${prefix}src="${proxyBase}${cleanAndEncode(url)}"`,
  );

  return result;
}

/* [MOLIO] Strip WeChat tracking pixels (1×1 transparent SVG data URIs) */
export function stripTrackingPixels(markdown: string): string {
  return markdown.replace(
    /!\[[^\]]*\]\(data:image\/svg\+xml,[^)]*1px[^)]*\)/g,
    '',
  );
}

/* [MOLIO] Frontmatter-safe preprocessing entry point for the doocs/md render path.
 *
 * The preprocessing chain below replaces [[wikilinks]] / ![[embeds]] with raw
 * HTML anchors. It must NEVER touch a leading YAML frontmatter block: the wiki
 * skills (wiki-build / wiki-save / wiki-ingest) mandate entries like
 *
 *   related:
 *     - "[[相关页面]]"
 *
 * Rewriting [[…]] inside a quoted YAML scalar injects unescaped double quotes
 * (`- "<a class="kb-wiki-link" …`), which makes the frontmatter invalid YAML —
 * js-yaml throws "bad indentation of a sequence entry", doocs/md's front-matter
 * parse fails, and its fallback renders the WHOLE text (frontmatter block
 * included) as body. This was reported by ARMS as a high-volume YAMLException.
 *
 * So: split off the frontmatter block, transform only the body, and re-attach
 * the block untouched. [[wikilinks]] inside frontmatter stay literal text,
 * which YAML parses fine (KbFrontmatterCard already displays them).
 *
 * The delimiter regex is FRONTMATTER_BLOCK_RE, imported from the vendored
 * renderer (doocs-md renderer-impl.ts) — a single source of truth shared
 * with its parse-failure fallback, so the two can never silently drift.
 * It mirrors the `front-matter` package's own detection (BOM, `---` /
 * `= yaml =` opening, `---` / `...` closing, CRLF tolerated) and is
 * deliberately a superset: protecting a block that front-matter ends up not
 * parsing is harmless, while missing one it DOES parse reintroduces the YAML
 * corruption this guard exists to prevent.
 */

export function preprocessKbMarkdown(
  markdown: string,
  vaultId?: string,
  notePath?: string,
): string {
  const transform = (body: string): string => {
    const stripped = stripTrackingPixels(body);
    const withEmbeds = vaultId ? preprocessWikiEmbeds(stripped, vaultId) : stripped;
    const proxied = proxyExternalImages(withEmbeds);
    // After the two above, so their output is already absolute-URLed and gets
    // skipped by the local-image pass' external-URL guard. notePath is what
    // makes `![](图.png)` resolve against the note's own folder — Obsidian's
    // rule. Without it we can still resolve vault-root-relative paths.
    const localized = vaultId ? preprocessLocalImages(proxied, vaultId, notePath) : proxied;
    return preprocessWikiLinks(localized, vaultId);
  };

  const match = FRONTMATTER_BLOCK_RE.exec(markdown);
  if (!match) return transform(markdown);
  return match[0] + transform(markdown.slice(match[0].length));
}

interface UseKnowledgeReturn {
  transportState: ManagedTransportState;
  retryTransport(): void;
  // Data
  vaults: Vault[];
  activeVault: Vault | null;
  treeVaultId: string | null;
  tree: TreeNode[];
  /** 最近一次拉树失败的原因（面板显示可重试的错误条）；null = 正常。 */
  treeError: string | null;
  selectedFile: string | null;
  fileContent: FileContent | null;
  fileLoadError: string | null;
  history: KbHistoryEntry[];

  // UI state
  panelWidth: number;
  searchQuery: string;
  loading: boolean;

  // Wiki state
  wikiInitialized: boolean;

  // Typeset mode state
  isTypesetMode: boolean;
  themeConfig: ThemeConfig;
  editedContent: string | null;

  // Edit mode state
  isEditMode: boolean;

  // Modals
  showVaultSwitcher: boolean;
  showAddVault: boolean;
  showImport: boolean;
  showCoseInstallPrompt: boolean;

  // Actions
  selectVault: (id: string) => void;
  createVault: (name: string, path: string, description?: string) => Promise<void>;
  /** 知识库文件夹被移动后的重新定位：改注册路径（vault id 不变）并重拉树。 */
  relocateVault: (id: string, nextPath: string) => Promise<void>;
  refreshVaults: () => Promise<void>;
  openVault: (path: string) => Promise<void>;
  deleteVault: (id: string) => Promise<void>;
  selectFile: (path: string | null) => void;
  /** 重新拉取文件树；返回是否成功（失败原因同时写进 treeError）。 */
  refreshTree: () => Promise<boolean>;
  /** 「库变了」信号计数（每次 refreshTree +1）——供图谱等派生视图订阅自动刷新。 */
  treeRevision: number;
  checkWikiStatus: () => void;
  setPanelWidth: (w: number) => void;
  setSearchQuery: (q: string) => void;
  setShowVaultSwitcher: (show: boolean) => void;
  setShowAddVault: (show: boolean) => void;
  setShowImport: (show: boolean) => void;

  // File operations
  createFile: (relPath: string, content?: string) => Promise<void>;
  createFolder: (relPath: string) => Promise<void>;
  deleteFile: (relPath: string) => Promise<void>;
  deleteFolder: (relPath: string) => Promise<void>;
  renameFile: (oldPath: string, newPath: string) => Promise<void>;
  saveFile: (relPath: string, content: string) => Promise<void>;

  // Typeset actions
  toggleTypesetMode: () => void;
  setTypesetMode: (on: boolean) => void;
  setThemeConfig: (config: ThemeConfig) => void;
  setEditedContent: (content: string) => void;
  copyToClipboard: () => Promise<void>;
  publishToChrome: () => Promise<void>;
  setShowCoseInstallPrompt: (show: boolean) => void;

  // Edit mode actions
  toggleEditMode: () => void;
  setEditMode: (on: boolean) => void;

  // Force load oversized files
  forceLoadFile: () => Promise<void>;
}

async function listPickerVaults(): Promise<Vault[]> {
  return api.listVaults();
}

export function useKnowledge(): UseKnowledgeReturn {
  const [vaults, setVaults] = useState<Vault[]>(() =>
    vaultStore.getVaultsLoaded() ? vaultStore.getVaults() : [],
  );
  // Mirror vaults in a ref so async callbacks (create/open/delete) can compute
  // the next list without reading a stale closure — and without putting the
  // vaultStore sync *inside* the setVaults updater (that side effect runs in
  // React's render phase and triggers "Cannot update App while rendering
  // KnowledgeBasePage" because vaultStore.emit() forces an App re-render via
  // useSyncExternalStore).
  const vaultsRef = useRef<Vault[]>(vaults);
  vaultsRef.current = vaults;
  // Read active vault ID from the shared store so App.tsx stays in sync.
  const activeVaultId = useActiveVaultId();
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeVaultId, setTreeVaultId] = useState<string | null>(null);
  /** 最近一次拉树失败的原因——面板据此显示可重试的错误条，不再是静默失败。 */
  const [treeError, setTreeError] = useState<string | null>(null);
  /** 树请求序号：并发刷新（创建/导入/聚焦/SSE/手动）只认最后发起的那一次。 */
  const treeSeqRef = useRef(0);
  const recentTrees = useRef(new Map<string, TreeNode[]>());
  const lastTreeLoadRef = useRef<{ vaultId: string; at: number }>({ vaultId: '', at: 0 });
  // 每次收到「库变了」的信号就 +1。文件树自己重取即可，但别的视图（图谱）需要知道
  // 「该重取了」这件事本身——把信号变成可订阅的计数器，比让每个视图各自开一条 SSE 便宜。
  const [treeRevision, setTreeRevision] = useState(0);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<FileContent | null>(null);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [history] = useState<KbHistoryEntry[]>([]);
  const [panelWidth, setPanelWidth] = useState(260);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);

  // Modals
  const [showVaultSwitcher, setShowVaultSwitcher] = useState(false);
  const [showAddVault, setShowAddVault] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showCoseInstallPrompt, setShowCoseInstallPrompt] = useState(false);

  // Typeset mode state
  const [isTypesetMode, setIsTypesetMode] = useState(false);
  const [themeConfig, setThemeConfig] = useState<ThemeConfig>(defaultThemeConfig);
  const [editedContent, setEditedContent] = useState<string | null>(null);

  // Edit mode state
  const [isEditMode, setIsEditMode] = useState(false);

  // Wiki state
  const [wikiInitialized, setWikiInitialized] = useState(false);
  const fileLoadRetryRef = useRef<{ key: string; timer: ReturnType<typeof setTimeout> | null }>({ key: '', timer: null });

  // 选中文件变化 → 全局悬浮对话的 @上下文跟随当前文件；hook 卸载（离开 KB 页）→ 置空（vault 保留全局）
  useEffect(() => {
    currentContextStore.set({ filePath: selectedFile, page: 'knowledge' });
    return () => {
      currentContextStore.set({ filePath: null, page: 'other' });
    };
  }, [selectedFile]);

  const clearFileLoadRetry = useCallback(() => {
    if (fileLoadRetryRef.current.timer) {
      clearTimeout(fileLoadRetryRef.current.timer);
      fileLoadRetryRef.current.timer = null;
    }
  }, []);

  const scheduleFileLoadRetry = useCallback((vaultId: string, filePath: string, requestKey: string) => {
    if (fileLoadRetryRef.current.key === requestKey) return;
    fileLoadRetryRef.current.key = requestKey;
    fileLoadRetryRef.current.timer = setTimeout(() => {
      fileLoadRetryRef.current.timer = null;
      api.readFile(vaultId, filePath)
        .then((content) => setFileContent(content))
        .catch(() => {});
    }, FILE_LOAD_RETRY_MS);
  }, []);


  // Load vaults on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await listPickerVaults();
        if (cancelled) return;
        setVaults(list);
        vaultStore.setVaults(list); // shared store handles auto-selection
      } catch {
        // No vaults yet — fine
      }
    })();
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Re-fetch the vault list into both local state and the shared store. */
  const refreshVaults = useCallback(async () => {
    const list = await listPickerVaults();
    setVaults(list);
    vaultStore.setVaults(list);
  }, []);

  /**
   * ?manage=1 —— 主页「首次运行引导卡」的建库入口：到知识库页直接把知识库管理器
   * 打开，省掉用户自己找建库入口那一步（找不到入口正是这次事故的一环）。
   * 读完即从 URL 摘掉——刷新不该再弹一次；?vault= 原样保留。
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('manage') !== '1') return;
    setShowVaultSwitcher(true);
    params.delete('manage');
    const qs = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
  }, []);

  /**
   * 拉取并应用文件树。并发的多次刷新（创建、导入、窗口聚焦、SSE、手动刷新）
   * 只认最后发起的一次：慢的旧响应后到不会把新树覆盖回去。
   * 失败写进 treeError 供面板显示——以前此处静默吞掉，用户只能看到一棵不动的旧树。
   */
  const loadTree = useCallback(async (vaultId: string): Promise<boolean> => {
    const seq = ++treeSeqRef.current;
    lastTreeLoadRef.current = { vaultId, at: Date.now() };
    try {
      const t = await api.getFileTree(vaultId);
      if (seq !== treeSeqRef.current) return true; // 已被更新的请求取代
      lastTreeLoadRef.current = { vaultId, at: Date.now() };
      const recent = recentTrees.current;
      recent.delete(vaultId);
      recent.set(vaultId, t);
      if (recent.size > 6) recent.delete(recent.keys().next().value!);
      setTree(t);
      setTreeVaultId(vaultId);
      setTreeError(null);
      return true;
    } catch (err) {
      if (seq !== treeSeqRef.current) return true;
      recentTrees.current.delete(vaultId);
      setTree([]);
      setTreeVaultId(null);
      setTreeError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, []);

  // Track previous vault ID to distinguish mount vs vault switch
  const prevVaultIdRef = useRef<string | null>(null);

  // Load tree when vault changes
  useEffect(() => {
    if (!activeVaultId) return;
    const isVaultSwitch = prevVaultIdRef.current !== null && prevVaultIdRef.current !== activeVaultId;
    prevVaultIdRef.current = activeVaultId;

    let cancelled = false;
    (async () => {
      const preview = recentTrees.current.get(activeVaultId);
      setLoading(!preview);
      setTree(preview ?? []);
      setTreeVaultId(null);
      setTreeError(null);

      // Only clear selection on explicit vault switch, not on mount/remount
      // (tab restore sets selectedFile via KnowledgeBasePage useEffect)
      if (isVaultSwitch) {
        setSelectedFile(null);
        setFileContent(null);
      }
      await loadTree(activeVaultId);
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; treeSeqRef.current++; };
  }, [activeVaultId, loadTree]);

  // Check wiki status when vault changes
  useEffect(() => {
    if (!activeVaultId) {
      setWikiInitialized(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const status = await api.getWikiStatus(activeVaultId);
        if (!cancelled) setWikiInitialized(status.initialized);
      } catch {
        if (!cancelled) setWikiInitialized(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeVaultId]);

  // Refresh tree when window regains focus (detects external file changes)
  useEffect(() => {
    if (!activeVaultId) return;

    let lastFocusTime = Date.now();
    const MIN_FOCUS_INTERVAL = 2500; // Prevent rapid refreshes on modal/iframe focus transitions

    const handleFocus = async () => {
      const now = Date.now();
      if (now - lastFocusTime < MIN_FOCUS_INTERVAL) return;
      if (
        lastTreeLoadRef.current.vaultId === activeVaultId &&
        now - lastTreeLoadRef.current.at < MIN_FOCUS_INTERVAL
      ) {
        return;
      }
      lastFocusTime = now;
      await loadTree(activeVaultId);
    };

    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [activeVaultId, loadTree]);

  // Load file content when file selected
  useEffect(() => {
    if (!activeVaultId || !selectedFile) return;
    // Reset edited content and error when switching files
    setEditedContent(null);
    setFileLoadError(null);
    let cancelled = false;
    const requestKey = `${activeVaultId}:${selectedFile}`;

    clearFileLoadRetry();

    (async () => {
      try {
        const content = await api.readFile(activeVaultId, selectedFile);
        if (!cancelled) {
          setFileContent(content);
          setFileLoadError(null);
        }
      } catch (err) {
        if (cancelled) return;
        // Match the HTTP status as a word boundary so an unrelated error whose
        // message happens to contain "404" elsewhere isn't misclassified.
        const is404 = err instanceof Error && /\b404\b/.test(err.message);
        if (is404) {
          setFileContent(null);
          // Store a stable code, not a locale string — the display layer
          // (KbMainContent) renders the user-facing message via i18n.
          setFileLoadError('not_found');
        } else {
          setFileContent(null);
          scheduleFileLoadRetry(activeVaultId, selectedFile, requestKey);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [activeVaultId, selectedFile, clearFileLoadRetry, scheduleFileLoadRetry]);

  const activeVault = vaults.find((v) => v.id === activeVaultId) ?? null;

  // Switching does NOT dismiss the manager: the manager is also where a vault's
  // own settings live (external source roots), and closing on pick forced a
  // reopen for "pick the vault, then configure it". Leaving is explicit —
  // the ✕, Escape, or an overlay click.
  const selectVault = useCallback((id: string) => {
    vaultStore.setActiveVaultId(id);
  }, []);

  const createVault = useCallback(async (name: string, path: string, description?: string) => {
    const vault = await api.createVault({ name, path, description });
    const next = [vault, ...vaultsRef.current];
    setVaults(next);
    vaultStore.setVaults(next);
    vaultStore.setActiveVaultId(vault.id);
    setShowAddVault(false);
  }, []);

  const openVault = useCallback(async (path: string) => {
    // Derive a name from the last path segment
    const name = path.split(/[\\/]+/).filter(Boolean).pop() || '未命名知识库';
    const vault = await api.createVault({ name, path, description: `从本地文件夹打开: ${path}` });
    const next = [vault, ...vaultsRef.current];
    setVaults(next);
    vaultStore.setVaults(next);
    vaultStore.setActiveVaultId(vault.id);
  }, []);

  // 重新定位（PATCH /vaults/:id）：vault id 不变 ⇒ 会话关联/入库状态/外部素材根
  // 全保留。文件夹内容原样（同盘移动），相对路径不变 ⇒ 选中文件与打开的 Tab 仍有效，
  // 不清 selection；只重拉树让 pathMissing 消失、新内容可见。
  const relocateVault = useCallback(async (id: string, nextPath: string) => {
    const updated = await api.updateVaultPath(id, nextPath);
    const next = vaultsRef.current.map((v) => (v.id === id ? updated : v));
    setVaults(next);
    vaultStore.setVaults(next);
    await loadTree(id);
  }, [loadTree]);

  const deleteVault = useCallback(async (id: string) => {
    await api.deleteVault(id);
    const next = vaultsRef.current.filter((v) => v.id !== id);
    setVaults(next);
    vaultStore.setVaults(next);
    if (activeVaultId === id) {
      vaultStore.setActiveVaultId(null);
      setTree([]);
      setTreeVaultId(null);
      setSelectedFile(null);
      setFileContent(null);
    }
  }, [activeVaultId]);

  const selectFile = useCallback((path: string | null) => {
    setSelectedFile(path);
    // Reset edit/typeset mode when switching files — mode state is global,
    // not per-tab, so leaving it set would leak into the newly opened file.
    setIsEditMode(false);
    setIsTypesetMode(false);
  }, []);

  const refreshTree = useCallback(async (): Promise<boolean> => {
    if (!activeVaultId) return false;
    setTreeRevision((v) => v + 1);
    // Re-check wiki status after tree refresh (build may have created INDEX.md)
    api.getWikiStatus(activeVaultId)
      .then((s) => setWikiInitialized(s.initialized))
      .catch(() => {});
    return loadTree(activeVaultId);
  }, [activeVaultId, loadTree]);

  const checkWikiStatus = useCallback(() => {
    if (!activeVaultId) return;
    api.getWikiStatus(activeVaultId)
      .then((s) => setWikiInitialized(s.initialized))
      .catch(() => {});
  }, [activeVaultId]);

  const [transportState, setTransportState] = useState<ManagedTransportState>('open');
  const liveEvents = useRef<ManagedEventSubscription | null>(null);
  const retryTransport = useCallback(() => {
    void accessController.revalidate('stream-error').then(() => { if (accessController.getContext()) liveEvents.current?.reconnect(); });
  }, []);

  // Live tree refresh via SSE — daemon's VaultWatcher pushes `tree-changed`
  // when files land externally (Chrome extension clippings, weixin media,
  // external edits), so the tree updates without needing window focus.
  //
  // 但这条 SSE 是**长连接**，且只在「窗口在前台」时才有必要持有：
  // 后台窗口本来就靠 focus 时的 loadTree 补齐（见上面的 focus effect）。
  //
  // 为什么必须门控（2026-11-03 黑屏事故）：daemon 只提供 HTTP/1.1，Chromium
  // 对同一 host 的 HTTP/1.1 socket 上限是 6 条。每个知识库窗口各占一条常驻
  // SSE → 窗口开够 6 个后连接池被占满 → 之后新窗口的主框架导航永远排队
  // 拿不到 socket → 窗口停在深色启动页上永远加载不出来（桌面端日志里的
  // "page load still in flight (daemon busy?)"）。实测：同窗口内持 5 条长
  // 连接后再导航即卡死 >15s；连开 7 个窗口，第 7 个必挂。
  //
  // 改成「只有聚焦的窗口持有 SSE」后，同时最多一条常驻长连接，池子永远用不满。
  const [windowFocused, setWindowFocused] = useState(true);

  // 窗口聚焦态：blur 时关掉常驻 SSE（省连接），focus 时重新接上。
  // 初值 true——窗口刚创建时就是前台的；E2E/无头环境不发 focus 事件，
  // 默认保持有 SSE，避免测试环境与真实行为分叉。
  useEffect(() => {
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    if (!activeVaultId) return;
    if (!windowFocused) return;
    const es = openManagedEvents({ url: () => `/api/knowledge/vaults/${activeVaultId}/events`, onState: setTransportState, onMessage: (msg) => {
      try {
        const payload = JSON.parse(msg.data);
        if (payload?.type === 'tree-changed') void refreshTree();
      } catch {
        // Ignore keepalive pings / parse errors
      }
    }});
    // Reconnection and session verification belong to managed-events.
    liveEvents.current = es;
    return () => { es.close(); if (liveEvents.current === es) liveEvents.current = null; };
  }, [activeVaultId, refreshTree, windowFocused]);

  // File operations
  const createFile = useCallback(async (relPath: string, content = '') => {
    if (!activeVaultId) return;
    await api.writeFile(activeVaultId, relPath, content);
    // Refresh tree and select the new file
    await loadTree(activeVaultId);
    setSelectedFile(relPath);
  }, [activeVaultId, loadTree]);

  const createFolder = useCallback(async (relPath: string) => {
    if (!activeVaultId) return;
    await api.createDirectory(activeVaultId, relPath);
    await loadTree(activeVaultId);
  }, [activeVaultId, loadTree]);

  const deleteFile = useCallback(async (relPath: string) => {
    if (!activeVaultId) return;
    await api.deleteFile(activeVaultId, relPath);
    // If the deleted file is currently selected, clear it
    if (selectedFile === relPath) {
      setSelectedFile(null);
      setFileContent(null);
    }
    await loadTree(activeVaultId);
  }, [activeVaultId, selectedFile, loadTree]);

  const deleteFolder = useCallback(async (relPath: string) => {
    if (!activeVaultId) return;
    await api.deleteDirectory(activeVaultId, relPath);
    // If the selected file is inside the deleted folder, clear it
    if (selectedFile && (selectedFile === relPath || selectedFile.startsWith(relPath + '/'))) {
      setSelectedFile(null);
      setFileContent(null);
    }
    await loadTree(activeVaultId);
  }, [activeVaultId, selectedFile, loadTree]);

  const renameFile = useCallback(async (oldPath: string, newPath: string) => {
    if (!activeVaultId) return;
    await api.renameFile(activeVaultId, oldPath, newPath);
    // If the renamed file is currently selected, update selection
    if (selectedFile === oldPath) {
      setSelectedFile(newPath);
    }
    await loadTree(activeVaultId);
  }, [activeVaultId, selectedFile, loadTree]);

  const saveFile = useCallback(async (relPath: string, content: string) => {
    if (!activeVaultId) return;
    await api.writeFile(activeVaultId, relPath, content);
    // Update the cached fileContent to reflect the saved state
    setFileContent((prev) => prev && prev.path === relPath
      ? { ...prev, content, modifiedAt: Date.now() }
      : prev);
    // Also clear the editedContent marker so the UI knows we're in sync
    setEditedContent(null);
  }, [activeVaultId]);

  const forceLoadingRef = useRef(false);
  const forceLoadFile = useCallback(async () => {
    if (!activeVaultId || !selectedFile || forceLoadingRef.current) return;
    forceLoadingRef.current = true;
    try {
      const content = await api.readFile(activeVaultId, selectedFile, { force: true });
      setFileContent(content);
      setFileLoadError(null);
    } catch (e) {
      setFileLoadError(e instanceof Error ? e.message : 'Force load failed');
    } finally {
      forceLoadingRef.current = false;
    }
  }, [activeVaultId, selectedFile]);

  // Typeset mode actions
  const toggleTypesetMode = useCallback(() => {
    setIsTypesetMode((prev) => !prev);
  }, []);

  const setTypesetMode = useCallback((on: boolean) => {
    setIsTypesetMode(on);
    if (!on) {
      // When exiting typeset mode, clear the edited content marker
      setEditedContent(null);
    }
  }, []);

  const handleEditedContentChange = useCallback((content: string) => {
    setEditedContent(content);
  }, []);

  const toggleEditMode = useCallback(() => {
    setIsEditMode((prev) => !prev);
  }, []);

  const setEditMode = useCallback((on: boolean) => {
    setIsEditMode(on);
  }, []);

  const copyToClipboard = useCallback(async () => {
    const markdownSource = editedContent ?? fileContent?.content ?? '';
    if (!markdownSource) return;

    // Get the rendered HTML from the preview container (#output)
    const outputEl = document.querySelector('#output');
    const html = outputEl?.innerHTML ?? '';

    // Get resolved theme CSS from the injected <style> tag.
    // Theme CSS is scoped to #output (by wrapCSSWithScope) for correct
    // preview rendering, but the pasted HTML is #output.innerHTML —
    // there is no #output wrapper in the paste target. Strip the scope
    // prefix so CSS rules match elements in WeChat / editors.
    const themeStyleEl = document.getElementById('md-theme');
    const rawCss = themeStyleEl?.textContent ?? '';

    if (html) {
      const unscopedCss = rawCss ? rawCss.replace(/#output\s+/g, '') : '';
      const styledHtml = unscopedCss
        ? `<style>${unscopedCss}</style>${html}`
        : html;
      await copyHtml(styledHtml, markdownSource);
    } else {
      // Fallback: plain text only (no preview rendered yet)
      await copyHtml('', markdownSource);
    }
  }, [editedContent, fileContent]);

  const publishToChrome = useCallback(async () => {
    const markdownSource = editedContent ?? fileContent?.content ?? '';
    if (!markdownSource) return;

    // 1. Get rendered HTML from #output
    const outputEl = document.querySelector('#output');
    const html = outputEl?.innerHTML ?? '';

    // 2. Get resolved theme CSS from <style id="md-theme">
    const themeStyleEl = document.getElementById('md-theme');
    const css = themeStyleEl?.textContent ?? '';

    // 3. Extract title from markdown (first heading)
    const headingMatch = markdownSource.match(/^#{1,6}\s+(.+)$/m);
    const title = headingMatch?.[1]?.trim() ?? selectedFile?.split('/').pop()?.replace(/\.md$/, '') ?? '';

    // 4. Start bridge server and open in system browser
    //    Bridge page will detect window.$cose at runtime (works with both
    //    Chrome Store install and developer-mode sideload)
    const { bridgeUrl } = await api.startPublish({ title, markdown: markdownSource, html, css });
    window.open(bridgeUrl, '_blank');
  }, [editedContent, fileContent, selectedFile]);

  return {
    transportState: accessController.getContext()?.mode === 'server' ? transportState : 'open' as ManagedTransportState, retryTransport,
    vaults,
    activeVault,
    treeVaultId,
    tree,
    treeError,
    selectedFile,
    fileContent,
    fileLoadError,
    history,
    panelWidth,
    searchQuery,
    loading,
    wikiInitialized,
    isTypesetMode,
    themeConfig,
    editedContent,
    isEditMode,
    showVaultSwitcher,
    showAddVault,
    showImport,
    showCoseInstallPrompt,
    selectVault,
    createVault,
    relocateVault,
    refreshVaults,
    deleteVault,
    selectFile,
    refreshTree,
    treeRevision,
    checkWikiStatus,
    setPanelWidth,
    setSearchQuery,
    setShowVaultSwitcher,
    setShowAddVault,
    setShowImport,
    openVault,
    createFile,
    createFolder,
    deleteFile,
    deleteFolder,
    renameFile,
    saveFile,
    toggleTypesetMode,
    setTypesetMode,
    setThemeConfig,
    setEditedContent: handleEditedContentChange,
    copyToClipboard,
    publishToChrome,
    setShowCoseInstallPrompt,
    toggleEditMode,
    setEditMode,
    forceLoadFile,
  };
}
