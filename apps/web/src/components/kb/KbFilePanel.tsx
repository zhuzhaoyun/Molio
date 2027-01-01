/**
 * Left file panel — toolbar, search, file tree, vault bar.
 * Owns the tree's expansion state so the collapse/expand-all toggle can read
 * and mutate it directly (no round-trip through the page).
 */

import type { ReactNode } from 'react';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, useCallback } from 'react';
import type { TreeNode, Vault } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { KbFileTree } from './KbFileTree';
import { KbVaultTabs } from './KbVaultTabs';
import { VaultMissingCard } from './VaultMissingCard';
import { OpenNewWindowIcon } from '../icons';
import { openInNewWindow } from '../../utils/openWindow';
import { DEFAULT_ROUTE } from '../../routes';

type SortBy = 'name' | 'modified' | 'size';

const SORT_OPTIONS: SortBy[] = ['name', 'modified', 'size'];

/** 目录栏折叠态的 localStorage 键。同源所有窗口共享（与 molio.kb.tabs 同域，
 *  桌面端多窗口一致）；视图偏好不按库区分。 */
const PANEL_COLLAPSED_KEY = 'molio.kb.filePanelCollapsed';
/** 折叠后细竖条的宽度（px）——只容得下顶部的「展开」按钮。 */
const PANEL_COLLAPSED_WIDTH = 28;
const EMPTY_EXPANDED_SET = new Set<string>();
/** Reused natural-order collator — avoids re-instantiating locale collation O(N log N) times per tree sort. */
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

interface KbFilePanelProps {
  width: number;
  tree: TreeNode[];
  selectedFile: string | null;
  searchQuery: string;
  vaultId?: string | null;
  vaultName: string;
  /** Harness 模式：全部知识库标签条数据（不传时保持原底部 vault bar）。 */
  vaults?: Vault[];
  /** Harness 模式：点击标签直接切换知识库。 */
  onSelectVault?: (id: string) => void;
  /** Active vault has ≥1 registered external root — see KbFileTree. */
  hasExternalRoots?: boolean;
  onSearchChange: (q: string) => void;
  onSelectFile: (path: string) => void;
  onNewFile: (parentPath?: string) => void;
  onNewFolder: (parentPath?: string) => void;
  onVaultClick: () => void;
  onAddToWiki?: (path: string, isDirectory: boolean) => void;
  /** Context menu handler — fired on right-click of any tree node */
  onContextMenu?: (node: TreeNode, e: React.MouseEvent) => void;
  /** Context menu handler — fired on right-click of the tree's blank area.
   *  Node right-clicks stopPropagation, so this only fires on empty space. */
  onBlankContextMenu?: (e: React.MouseEvent) => void;
  /** Path of node being renamed (null = none) */
  renamingPath?: string | null;
  /** Confirm rename: (oldPath, newName) */
  onRenameComplete?: (oldPath: string, newName: string) => void;
  /** Cancel rename */
  onRenameCancel?: () => void;
  /** Called when files are dropped from the OS file manager. */
  onImportFiles?: (files: File[], targetDir: string) => void;
  guideImport?: boolean;
  /** Open the import dialog. Kept separate from `onImportFiles` (which runs the
   *  ingest itself) — this one is the explicit, visible entry point. */
  onImportClick?: () => void;
  /** Called when a file is dragged from one directory to another within the tree. */
  onMoveFile?: (srcPath: string, destDir: string) => void;
  /** 最近一次拉树失败的原因；null/undefined = 正常。 */
  treeError?: string | null;
  /** 重试拉树（错误条上的「重试」）。 */
  onRetryTree?: () => void;
  /** vault.pathMissing：文件夹已不在注册路径（被移动/删除）→ 面板内容换成失效引导卡。
   *  文件树、搜索、新建等都藏起来——对不存在的磁盘路径做任何操作都只会失败。 */
  vaultPathMissing?: boolean;
  /** 失效库里 daemon 注册的旧路径（引导卡点名展示「Molio 在哪找的」）。 */
  vaultPath?: string;
  /** 引导卡提交迁移：新路径来自原生目录选择器（Electron）或内联输入框（浏览器）。 */
  onRelocateSubmit?: (path: string) => void;
  /** 迁移请求在途（引导卡按钮禁用防重复提交）。 */
  relocating?: boolean;
  /** 迁移失败的文案（daemon validateVaultPath 的拒绝原因原样透出）。 */
  relocateError?: string | null;
  /** 引导卡「移除此记录」——父层负责二次确认后调 deleteVault。 */
  onRemoveMissingVault?: () => void;
  /** 上架当前库到资源市场。**仅管理员渲染**——调用方按权限决定传不传
   *  （未判定/非管理员不传，按钮不出现，没有任何分流 UI）。 */
  onPublishVault?: () => void;
  children?: ReactNode;
}

/** Imperative API exposed via ref. */
export interface KbFilePanelHandle {
  /** Expand ancestors of `path`, scroll it into view, and briefly highlight it.
   *  Used after a move/rename so the user can see where the node ended up. */
  revealPath: (path: string) => void;
  makeRoomFor: (path: string) => void;
}

export const KbFilePanel = forwardRef<KbFilePanelHandle, KbFilePanelProps>(function KbFilePanel({
  width,
  tree,
  selectedFile,
  searchQuery,
  vaultId,
  vaultName,
  vaults,
  onSelectVault,
  hasExternalRoots = false,
  onSearchChange,
  onSelectFile,
  onNewFile,
  onNewFolder,
  onVaultClick,
  onAddToWiki,
  onContextMenu,
  onBlankContextMenu,
  renamingPath,
  onRenameComplete,
  onRenameCancel,
  onImportFiles,
  guideImport,
  onImportClick,
  onMoveFile,
  treeError,
  onRetryTree,
  vaultPathMissing = false,
  vaultPath,
  onRelocateSubmit,
  relocating,
  relocateError,
  onRemoveMissingVault,
  onPublishVault,
  children,
}, ref) {
  const { t } = useI18n();
  const showVaultTabs = Boolean(vaults?.length && onSelectVault);
  // Expansion state is scoped per vault so switching Vault A → Vault B doesn't
  // leak A's expanded folders into B (and switching back restores A's state).
  const [expandedByVault, setExpandedByVault] = useState<Map<string, Set<string>>>(() => new Map());
  const vaultKey = vaultId || '__default__';
  const vaultKeyRef = useRef(vaultKey);
  vaultKeyRef.current = vaultKey;
  const expandedPaths = expandedByVault.get(vaultKey) ?? EMPTY_EXPANDED_SET;
  const setExpandedPaths = useCallback(
    (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      const key = vaultKeyRef.current;
      setExpandedByVault((prevMap) => {
        const prevSet = prevMap.get(key) ?? EMPTY_EXPANDED_SET;
        const nextSet = typeof updater === 'function' ? updater(prevSet) : updater;
        const nextMap = new Map(prevMap);
        nextMap.delete(key);
        nextMap.set(key, nextSet);
        if (nextMap.size > 8) nextMap.delete(nextMap.keys().next().value!);
        return nextMap;
      });
    },
    [],
  );
  const anyExpanded = expandedPaths.size > 0;

  // Sort order applied to the whole tree (directories always first, sorted by
  // name; files sorted by the chosen key). Persisted across re-renders.
  const [sortBy, setSortBy] = useState<SortBy>('name');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortRef = useRef<HTMLDivElement>(null);

  // 目录栏折叠/展开：折叠后只剩一条「书脊」细竖条（顶部展开按钮 + 竖排库名），
  // 用户看得出当前库被折叠了、是哪个库。状态持久化——下次打开窗口保持上次的形态。
  const [preferredCollapsed, setPreferredCollapsed] = useState(() => {
    try { return localStorage.getItem(PANEL_COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  // A narrow reader can temporarily use the full width. Never persist this
  // as the user's directory preference, and allow expanding it immediately.
  const [readerPath, setReaderPath] = useState<string | null>(null);
  const panelCollapsed = preferredCollapsed || (!!readerPath && readerPath === selectedFile);
  useEffect(() => {
    if (!readerPath) return;
    const narrow = window.matchMedia('(max-width: 680px)');
    const reset = () => setReaderPath(null);
    if (!narrow.matches) return reset();
    narrow.addEventListener('change', reset);
    return () => narrow.removeEventListener('change', reset);
  }, [readerPath]);
  // 宽度过渡动画只在该标志为 true 的窗口期内挂（点击后约一个动画时长摘除）：
  // 若 transition:width 常驻，「拖拽调宽」的每一帧都会朝目标缓动，手感变橡皮筋。
  const [panelAnimating, setPanelAnimating] = useState(false);
  const applyCollapsed = useCallback((next: boolean) => {
    setReaderPath(null);
    setPanelAnimating(true);
    setPreferredCollapsed(next);
    try { localStorage.setItem(PANEL_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* 存储不可用时静默 */ }
  }, []);
  useEffect(() => {
    if (!panelAnimating) return;
    const t = setTimeout(() => setPanelAnimating(false), 280);
    return () => clearTimeout(t);
  }, [panelAnimating, panelCollapsed]);

  // Unified 新建 dropdown — note / folder / new-window. Positioned with
  // position:fixed computed from the trigger, so the file panel's overflow:hidden
  // can't clip it at narrow panel widths.
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const createRef = useRef<HTMLDivElement>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const [createMenuPos, setCreateMenuPos] = useState<{ left: number; top: number } | null>(null);

  const toggleCreateMenu = () => {
    const next = !createMenuOpen;
    if (next && createBtnRef.current) {
      const r = createBtnRef.current.getBoundingClientRect();
      setCreateMenuPos({ left: r.left, top: r.bottom + 6 });
    } else {
      setCreateMenuPos(null);
    }
    setCreateMenuOpen(next);
  };

  /** Blank-area right-click on the tree opens the root create menu. Node
   *  right-clicks stopPropagation in KbFileTree, so this only fires on empty space. */
  const handleTreeBlankContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    onBlankContextMenu?.(e);
  }, [onBlankContextMenu]);

  // Bumped each time the user hits "locate" — KbFileTree scrolls the active
  // file into view when this token changes (see TreeNodeItem effect).
  const [revealToken, setRevealToken] = useState(0);
  // Path to reveal (folder or file) — set after a move/rename so the user can
  // see where the node landed. Cleared by KbFileTree after the highlight fades.
  const [revealPath, setRevealPath] = useState<string | null>(null);

  useImperativeHandle(ref, () => ({
    makeRoomFor: (path: string) => {
      if (window.matchMedia('(max-width: 680px)').matches) setReaderPath(path);
    },
    revealPath: (path: string) => {
      if (!path) return;
      // Expand every ancestor directory so the path is rendered.
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) {
          next.add(parts.slice(0, i).join('/'));
        }
        return next;
      });
      setRevealPath(path);
      setRevealToken((n) => n + 1);
    },
  }), []);

  // Stable callback — TreeNodeItem's reveal-cleanup effect depends on this
  // reference; an inline arrow would reset its 1500ms timer on every render
  // and never let the highlight clear.
  const handleRevealConsumed = useCallback(() => setRevealPath(null), []);

  // Drag-over state for external file import
  const [dragOver, setDragOver] = useState<{
    type: 'root' | 'node';
    path?: string;
  } | null>(null);
  const dragCounterRef = useRef(0);

  const sortedTree = useMemo(() => sortTree(tree, sortBy), [tree, sortBy]);

  const togglePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const collapseAll = useCallback(() => setExpandedPaths(new Set()), []);
  const expandAll = useCallback(
    () => setExpandedPaths(new Set(collectDirPaths(sortedTree))),
    [sortedTree],
  );

  // Locate the currently selected file in the tree: expand every ancestor
  // directory so the file item is rendered, then bump the reveal token so the
  // item scrolls itself into view.
  const locateFile = useCallback(() => {
    if (!selectedFile) return;
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      const parts = selectedFile.split('/');
      for (let i = 1; i < parts.length; i++) {
        next.add(parts.slice(0, i).join('/'));
      }
      return next;
    });
    setRevealToken((n) => n + 1);
  }, [selectedFile]);

  // ── External drag-and-drop handlers ──

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Only handle external file drops (ignore internal drags)
    if (!e.dataTransfer.types.includes('Files')) return;
    dragCounterRef.current++;
    if (dragCounterRef.current === 1) {
      setDragOver({ type: 'root' });
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.dataTransfer.types.includes('Files')) return;
    // Default to root; the KbFileTree directory nodes will set "node" type
    // via onDragOverNode callback (bubbles up through CSS class changes)
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setDragOver(null);
      // Clean up any lingering highlight when drag leaves the panel
      document.querySelectorAll('.kb-tree-group.drag-target, .kb-tree-group.drag-reject, .kb-tree-group-label.drag-target, .kb-tree-group-label.drag-reject').forEach((el) => {
        el.classList.remove('drag-target', 'drag-reject');
      });
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setDragOver(null);

    // Clean up any lingering drag-target class on directory groups and labels
    document.querySelectorAll('.kb-tree-group.drag-target, .kb-tree-group-label.drag-target').forEach((el) => {
      el.classList.remove('drag-target');
    });

    // Read-only mounts are not drop targets — reject the drop outright.
    // A mounted group/file paints `drag-reject` and its own drop handler bails
    // out of the external-files branch WITHOUT preventDefault, so the event
    // reaches us; without this check the drop would resolve no target
    // directory (mounts carry no `data-drop-dir`) and get imported at the vault
    // ROOT — the mount says "refused", the write says "accepted, elsewhere".
    // Same for an internal move: nothing may be moved into or out of a mount.
    if ((e.target as HTMLElement).closest('[data-readonly]')) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    // Internal drag (no Files type): drop on panel background = move to root.
    // Drops on a specific directory's group are handled by that group's own
    // onDrop (which calls stopPropagation), so reaching here means the user
    // dropped on empty panel space.
    if (!e.dataTransfer.types.includes('Files')) {
      const srcPath = e.dataTransfer.getData('text/plain');
      // Only fire if srcPath is a known tree node — otherwise an external
      // text drag (e.g. selected text from another app) would land here as
      // a bogus move with garbage path.
      if (srcPath && findNodeByPath(tree, srcPath)) onMoveFile?.(srcPath, '');
      return;
    }

    // Check for folders — if any item in the file list is a directory, reject
    const { files } = e.dataTransfer;
    if (files.length === 0) return;

    // Determine target directory from drop position
    // The KbFileTree directory nodes set a data attribute during dragOver
    // We extract it from the event target
    let targetDir = '';
    const target = e.target as HTMLElement;
    const dirEl = target.closest('[data-drop-dir]');
    if (dirEl) {
      targetDir = dirEl.getAttribute('data-drop-dir') ?? '';
    }

    onImportFiles?.(Array.from(files), targetDir);
  }, [onImportFiles, onMoveFile, tree]);

  // Called by KbFileTree directory nodes during dragOver to update the panel's
  // drag indicator state for "drop on a specific directory".
  const handleNodeDragOver = useCallback((dirPath: string) => {
    setDragOver({ type: 'node', path: dirPath });
  }, []);

  const handleNodeDragLeave = useCallback(() => {
    setDragOver((prev) => prev?.type === 'node' ? { type: 'root' } : prev);
  }, []);

  // Close the sort menu on outside click / ESC (same pattern as the launcher)
  useEffect(() => {
    if (!sortMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (sortRef.current && !sortRef.current.contains(e.target as Node)) setSortMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSortMenuOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [sortMenuOpen]);

  // Same for the unified 新建 dropdown — close on outside click / ESC, and on
  // scroll/resize (the fixed-position menu would otherwise drift out of place).
  useEffect(() => {
    if (!createMenuOpen) return;
    const closeAll = () => { setCreateMenuOpen(false); setCreateMenuPos(null); };
    const onDown = (e: MouseEvent) => {
      if (createRef.current && !createRef.current.contains(e.target as Node)) closeAll();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeAll(); };
    const onScroll = () => closeAll();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    // capture=true so scrolling inside the tree (which bubbles) still closes it.
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [createMenuOpen]);

  // Ingest status counts for the vault stats bar. Only shown once the vault
  // has version tracking (any node carries ingestStatus). wiki/ subtree is
  // excluded — those are wiki products, not ingest sources.
  const stats = useMemo(() => countIngestStatus(tree), [tree]);
  const showStats = stats.pending + stats.clean + stats.modified > 0;

  const sortLabel: Record<SortBy, string> = {
    name: t('kb.sortByName'),
    modified: t('kb.sortByModified'),
    size: t('kb.sortBySize'),
  };

  const dragClass = dragOver
    ? dragOver.type === 'node'
      ? 'drag-over-node'
      : 'drag-over-root'
    : '';

  return (
    <aside
      className={`kb-file-panel ${dragClass}${panelCollapsed ? ' kb-file-panel--collapsed' : ''}${panelAnimating ? ' kb-file-panel--animating' : ''}`}
      style={{ width: panelCollapsed ? PANEL_COLLAPSED_WIDTH : width }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* 书脊 — 常驻挂载，靠 visibility/opacity 显隐（CSS 里控制过渡时序：
          折叠时延迟淡入、展开时先淡出让位）。整条可点击 = 展开，库名让
          「空白竖条」变成「这个库被折叠了」。 */}
      <div
        className="kb-file-rail"
        data-testid="kb-panel-spine"
        title={t('kb.expandPanel')}
        onClick={() => applyCollapsed(false)}
      >
        <button
          type="button"
          className="kb-file-rail__expand"
          title={t('kb.expandPanel')}
          onClick={() => applyCollapsed(false)}
          data-testid="kb-btn-panel-expand"
        >
          {/* panel-left-open — 侧栏展开的标准画法（Lucide 官方图形） */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 3v18" />
            <path d="m14 9 3 3-3 3" />
          </svg>
        </button>
        {/* 库名 = 折叠态的切库入口：点击打开仓库管理器（stopPropagation：
            书脊其余区域是「展开」，名字是「切换」，两个意图不能串）。
            name-slot 在按钮之下的剩余高度里纵向居中（CSS）。 */}
        {vaultName && (
          <span className="kb-file-rail__name-slot">
            <button
              type="button"
              className="kb-file-rail__name"
              title={t('kb.switchVault')}
              onClick={(e) => { e.stopPropagation(); onVaultClick(); }}
              data-testid="kb-spine-name"
            >
              {vaultName}
            </button>
          </span>
        )}
      </div>

      <div className="kb-file-panel__body" inert={panelCollapsed || undefined}>
      {showVaultTabs && vaults && onSelectVault && (
        <KbVaultTabs
          vaults={vaults}
          activeVaultId={vaultId ?? null}
          onSelect={onSelectVault}
          onManage={onVaultClick}
        />
      )}
      {vaultPathMissing ? (
        /* 文件夹已不在注册路径：整个操作面（工具栏/搜索/树）让位给失效引导卡。
           Harness 标签条 / 非 Harness 的底部 vault bar 仍保留——用户还能直接切到别的库。 */
        <div className="kb-vault-missing-wrap">
          <VaultMissingCard
            vaultPath={vaultPath ?? ''}
            relocating={relocating}
            relocateError={relocateError}
            onRelocateSubmit={(p) => onRelocateSubmit?.(p)}
            onRemove={() => onRemoveMissingVault?.()}
            onRetry={() => onRetryTree?.()}
          />
        </div>
      ) : (
      <>
      {/* Toolbar */}
      <div className="kb-file-toolbar">
        {/* 新建 — unified create menu: note / folder / new-window */}
        <div className="kb-create-menu" ref={createRef}>
          <button
            type="button"
            ref={createBtnRef}
            className="kb-create-btn"
            title={t('kb.create')}
            onClick={toggleCreateMenu}
            data-testid="kb-btn-create"
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
          >
            {/* plus — the universal "new" glyph (tooltip = 新建) */}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12h14" />
              <path d="M12 5v14" />
            </svg>
          </button>

          {createMenuOpen && (
            <div
              className="kb-create-dropdown"
              style={createMenuPos ?? undefined}
              data-testid="kb-create-dropdown"
              role="menu"
            >
              {/* 导入文件 — 置于首位。＋ 是通用的「添加」形状、又是工具栏第一颗按钮，
                  想「把已有的文件拿进来」的人第一反应就是点它；菜单里若只有新建项，
                  用户会在最显眼的控件上再次走进死胡同（原客户反馈的死因）。
                  与下方「新建/新窗口」用分隔线分组：拿进来 vs 造新的。 */}
              {onImportClick && (
                <>
                  <button
                    type="button"
                    className="kb-create-item kb-create-item--accent"
                    role="menuitem"
                    data-testid="kb-create-import"
                    onClick={() => { setCreateMenuOpen(false); setCreateMenuPos(null); onImportClick(); }}
                  >
                    {/* folder-input — 与工具栏那颗同一个形状 */}
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1" />
                      <path d="M2 13h10" />
                      <path d="m9 16 3-3-3-3" />
                    </svg>
                    <span>{t('kb.importTitle')}…</span>
                  </button>
                  <div className="kb-create-divider" />
                </>
              )}
              <button
                type="button"
                className="kb-create-item"
                role="menuitem"
                data-testid="kb-create-note"
                onClick={() => { setCreateMenuOpen(false); setCreateMenuPos(null); onNewFile(); }}
              >
                {/* file-plus */}
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="12" y1="18" x2="12" y2="12" />
                  <line x1="9" y1="15" x2="15" y2="15" />
                </svg>
                <span>{t('kb.newNote')}</span>
              </button>
              <button
                type="button"
                className="kb-create-item"
                role="menuitem"
                data-testid="kb-create-folder"
                onClick={() => { setCreateMenuOpen(false); setCreateMenuPos(null); onNewFolder(); }}
              >
                {/* folder-plus */}
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  <line x1="12" y1="11" x2="12" y2="17" />
                  <line x1="9" y1="14" x2="15" y2="14" />
                </svg>
                <span>{t('kb.newFolder')}</span>
              </button>

              <div className="kb-create-divider" />

              {/* 新窗口 — opens a fresh desktop window onto the knowledge base.
                  目标是显式的 DEFAULT_ROUTE 而不是 `'/'`：`/` 现在是入口重定向
                  （见 src/routes.ts），落点取决于新窗口那份 localStorage 里的
                  上次路由，等于把「新窗口开到哪」交给历史状态。 */}
              <button
                type="button"
                className="kb-create-item"
                role="menuitem"
                data-testid="kb-create-window"
                onClick={() => { setCreateMenuOpen(false); setCreateMenuPos(null); openInNewWindow(DEFAULT_ROUTE); }}
              >
                <OpenNewWindowIcon size={15} />
                <span>{t('kb.newWindow')}</span>
              </button>
            </div>
          )}
        </div>
        {/* 导入 — the explicit entry point. Drag-and-drop alone was undiscoverable:
            users reported not knowing how to get files into the knowledge base.

            跟「＋ 菜单首位的导入项」刻意重复，**别把其中任一处当冗余删掉**（2026-10-03 拍板）：
            两处位置相邻、图标相同，确实会让菜单项读起来像重复——但重复的代价只是观感，
            而删掉的代价是重演这次的事故（客户卡一小时）。分工是：这颗按钮管「一眼扫到、
            一次点到」，菜单项管「带文字的说明，接住点 ＋ 的反射动作」——图标可以看不懂，
            文字不会，而 tooltip 要悬停才出现、对「不知道有这功能」的人等于不存在。
            删按钮 → 导入退成两级菜单；删菜单项 → 只剩一个抽象图标。 */}
        {onImportClick && (
          <button
            type="button"
            className={`kb-btn-import kb-toolbar-btn-accent${guideImport ? ' kb-guide-pulse' : ''}`}
            title={t('kb.import')}
            onClick={onImportClick}
            data-testid="kb-btn-import"
          >
            {/* folder-input — 横向箭头进入文件夹 =「把文件放进这个库」。
                刻意不用「托盘 + 向下箭头」：那是 download 的标准画法，而本工具栏右侧的
                「发布」正是它的镜像（托盘 + 向上箭头 = upload），两颗按钮会读成一对
                下载/上传；何况资源市场里真的有一个「下载」。横向箭头没有这种读法。 */}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1" />
              <path d="M2 13h10" />
              <path d="m9 16 3-3-3-3" />
            </svg>
          </button>
        )}
        <button
          type="button"
          title={selectedFile ? t('kb.locateFile') : t('kb.locateFileNeedFile')}
          onClick={locateFile}
          disabled={!selectedFile}
          data-testid="kb-btn-locate"
        >
          {/* crosshair — reveal current file in tree */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="7" />
            <line x1="12" y1="2" x2="12" y2="5" />
            <line x1="12" y1="19" x2="12" y2="22" />
            <line x1="2" y1="12" x2="5" y2="12" />
            <line x1="19" y1="12" x2="22" y2="12" />
            <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
          </svg>
        </button>
        <div style={{ flex: 1 }} />
        {/* Sort order dropdown — directories always first; files by chosen key */}
        <div className="kb-sort-menu" ref={sortRef}>
          <button
            type="button"
            title={`${t('kb.sortLabel')}: ${sortLabel[sortBy]}`}
            onClick={() => setSortMenuOpen((o) => !o)}
            data-testid="kb-btn-sort"
            aria-haspopup="menu"
            aria-expanded={sortMenuOpen}
          >
            {/* arrow-down-wide-narrow — sort */}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5h10" />
              <path d="M11 9h7" />
              <path d="M11 13h4" />
              <path d="m3 17 3 3 3-3" />
              <path d="M6 18V4" />
            </svg>
          </button>
          {sortMenuOpen && (
            <div className="kb-sort-dropdown" data-testid="kb-sort-dropdown" role="menu">
              {SORT_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className={`kb-sort-item ${opt === sortBy ? 'is-active' : ''}`}
                  role="menuitemradio"
                  aria-checked={opt === sortBy}
                  data-testid={`kb-sort-${opt}`}
                  onClick={() => { setSortBy(opt); setSortMenuOpen(false); }}
                >
                  <span className="kb-sort-check">{opt === sortBy ? '✓' : ''}</span>
                  {sortLabel[opt]}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* Collapse-all / Expand-all toggle — reflects actual tree state */}
        <button
          type="button"
          title={anyExpanded ? t('kb.collapseAll') : t('kb.expandAll')}
          onClick={anyExpanded ? collapseAll : expandAll}
          data-testid="kb-btn-collapse-all"
        >
          {anyExpanded ? (
            // chevrons-up (collapse)
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 13 12 7 18 13" />
              <polyline points="6 19 12 13 18 19" />
            </svg>
          ) : (
            // chevrons-down (expand)
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 7 12 13 18 7" />
              <polyline points="6 13 12 19 18 13" />
            </svg>
          )}
        </button>
        {/* 上架 — 仅管理员可见（权限门控渲染）：accent 描边胶囊的量级与导入的
            无边框 accent 图标区分开。2026-11-23 修正：按钮曾因「非管理员点击被
            分流到官网」整体移除，正解是按权限显隐（无权限者根本看不到，分流 UI
            永久移除）。位置在折叠按钮左侧——边缘位留给「收起面板」这种视图控件，
            内容动作靠内；顺带把两颗形近的折叠按钮（树/栏）隔开。 */}
        {onPublishVault && (
          <button
            type="button"
            className="kb-btn kb-btn-publish"
            title={t('vault.publish')}
            onClick={onPublishVault}
            data-testid="kb-btn-publish-vault"
          >
            {/* upload — 与左侧导入的 folder-input 互为镜像：横向箭头进文件夹
                （入库）、托盘向上箭头出库（上架）。 */}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </button>
        )}
        {/* 目录栏折叠 — 2026-11-23 从「发布到资源库」的原边缘槽位左移一格换入
            （发布按钮同日恢复为管理员可见，见上）。注意与左边「折叠全部/展开全部」
            （管树节点）是两回事：这颗管目录栏本身。折叠后成「书脊」竖条
            （库名竖排），展开入口不丢。 */}
        <button
          type="button"
          title={t('kb.collapsePanel')}
          onClick={() => applyCollapsed(true)}
          data-testid="kb-btn-panel-collapse"
        >
          {/* panel-left-close — 侧栏折叠的标准画法（Lucide 官方图形） */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 3v18" />
            <path d="m16 15-3-3 3-3" />
          </svg>
        </button>
      </div>

      {/* Search */}
      <div className="kb-search-bar">
        <input
          type="text"
          data-testid="kb-tree-search"
          placeholder={t('kb.searchPlaceholder')}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
      </div>

      {/* Ingest status summary — only when the vault has version tracking */}
      {showStats && (
        <div className="kb-ingest-stats" data-testid="kb-ingest-stats">
          <span className="kb-ingest-stats__item is-pending">待入库 {stats.pending}</span>
          <span className="kb-ingest-stats__sep">·</span>
          <span className="kb-ingest-stats__item is-clean">已入库 {stats.clean}</span>
          <span className="kb-ingest-stats__sep">·</span>
          <span className="kb-ingest-stats__item is-modified">待更新 {stats.modified}</span>
        </div>
      )}

      {/* 拉树失败：错误条常驻到下一次成功刷新为止（以前这里完全静默） */}
      {treeError ? (
        <div className="kb-tree-error" role="alert" data-testid="kb-tree-error">
          <span className="kb-tree-error__msg">目录加载失败：{treeError}</span>
          {onRetryTree && (
            <button
              type="button"
              className="kb-btn kb-btn-ghost kb-tree-error__retry"
              data-testid="kb-tree-retry"
              onClick={onRetryTree}
            >
              重试
            </button>
          )}
        </div>
      ) : null}

      {/* File tree */}
      <div className="kb-tree-scroll" onContextMenu={handleTreeBlankContextMenu}>
        <KbFileTree
          nodes={sortedTree}
          selectedFile={selectedFile}
          searchQuery={searchQuery}
          onClearSearch={() => onSearchChange('')}
          expandedPaths={expandedPaths}
          hasExternalRoots={hasExternalRoots}
          revealToken={revealToken}
          revealPath={revealPath}
          onRevealConsumed={handleRevealConsumed}
          onTogglePath={togglePath}
          onSelectFile={onSelectFile}
          onAddToWiki={onAddToWiki}
          onContextMenu={onContextMenu}
          renamingPath={renamingPath}
          onRenameComplete={onRenameComplete}
          onRenameCancel={onRenameCancel}
          onMoveFile={onMoveFile}
          onNodeDragOver={handleNodeDragOver}
          onNodeDragLeave={handleNodeDragLeave}
        />
      </div>
      </>
      )}

      {/* Vault bar */}
      {!showVaultTabs && (
      <div className="kb-vault-bar" onClick={onVaultClick}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ flexShrink: 0 }}>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <path d="M2 7h12" />
          <circle cx="5" cy="10" r="0.8" fill="currentColor" />
        </svg>
        <span className="kb-vault-bar__name">{vaultName || t('kb.noVaultSelected')}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
          <polyline points="3 5 6 8 9 5" />
        </svg>
      </div>
      )}

      {/* Resize handle */}
      {children}
      </div>
    </aside>
  );
});

/** Collect every directory path in the tree (for expand-all). */
function collectDirPaths(nodes: TreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      if (n.type === 'directory') {
        paths.push(n.path);
        if (n.children) walk(n.children);
      }
    }
  };
  walk(nodes);
  return paths;
}

/** Find a tree node by exact path (used to validate internal drag sources). */
function findNodeByPath(nodes: TreeNode[], path: string): TreeNode | undefined {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.type === 'directory' && n.children) {
      const found = findNodeByPath(n.children, path);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Return a sorted copy of the tree. Directories always come first (sorted by
 * name); files are sorted by the chosen key. For `modified`/`size`, missing
 * values sort to the bottom; name sorts ascending, the rest descending
 * (newest / largest first). Does not mutate the input.
 */
function sortTree(nodes: TreeNode[], sortBy: SortBy): TreeNode[] {
  const sorted = [...nodes].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    if (a.type === 'directory') return NAME_COLLATOR.compare(a.name, b.name);
    if (sortBy === 'modified') {
      const av = a.modifiedAt ?? 0;
      const bv = b.modifiedAt ?? 0;
      return bv - av; // newest first
    }
    if (sortBy === 'size') {
      const av = a.size ?? 0;
      const bv = b.size ?? 0;
      return bv - av; // largest first
    }
    return NAME_COLLATOR.compare(a.name, b.name);
  });
  return sorted.map((n) =>
    n.type === 'directory' && n.children ? { ...n, children: sortTree(n.children, sortBy) } : n,
  );
}

/**
 * Count ingest-status badges across the tree, excluding the wiki/ subtree
 * (wiki pages are products, not ingest sources).
 */
function countIngestStatus(nodes: TreeNode[]): { pending: number; clean: number; modified: number } {
  const counts = { pending: 0, clean: 0, modified: 0 };
  const walk = (list: TreeNode[], inWiki: boolean) => {
    for (const n of list) {
      const insideWiki = inWiki || n.path === 'wiki' || n.path.startsWith('wiki/');
      if (n.type === 'directory' && n.children) {
        walk(n.children, insideWiki);
        continue;
      }
      if (insideWiki) continue;
      if (n.ingestStatus === 'pending') counts.pending++;
      else if (n.ingestStatus === 'tracked-clean') counts.clean++;
      else if (n.ingestStatus === 'tracked-modified') counts.modified++;
    }
  };
  walk(nodes, false);
  return counts;
}
