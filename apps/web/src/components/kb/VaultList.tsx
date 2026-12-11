/**
 * Left-side vault list panel — Obsidian-style.
 *
 * Row actions live behind the `⋯` trigger as a real MENU (the glyph means
 * "more options" everywhere else in this app — OverflowMenu, MessageToolbar —
 * so it must not jump straight to a destructive dialog). Regression (2026-09):
 * the trigger opened the delete confirmation directly, so users looking for
 * "options" got a scary dialog instead, and the hover-only reveal made the
 * control unreachable on touch devices.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Vault } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { ConfirmDialog } from './KbModals';
import { CopyIcon, FolderIcon, MoreIcon, TrashIcon } from '../icons';
import { isRevealAvailable, revealInFolder } from '../../utils/reveal';
import { searchVaults, sortVaultsByName, VAULT_LIST_SEARCH_THRESHOLD, vaultFolderHint, pickRecentVaults } from '../../utils/vaultList';
import { useRecentVaultIds } from '../../stores/vaultRecency';

interface VaultListProps {
  vaults: Vault[];
  activeVaultId: string | null;
  onSelect: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
}

/** Anchor a menu at the trigger's bottom-right corner. */
interface MenuAnchor {
  vault: Vault;
  x: number;
  y: number;
}

export function VaultList({ vaults, activeVaultId, onSelect, onDelete }: VaultListProps) {
  const [deleteTarget, setDeleteTarget] = useState<Vault | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [copyHint, setCopyHint] = useState(false);
  const copyHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { t } = useI18n();

  // Reveal needs the Electron bridge (window.__electron__.showItemInFolder);
  // the browser (dev / E2E / NAS remote) has no such API, so the item is not
  // rendered at all rather than shown-and-broken.
  const canReveal = isRevealAvailable();

  const openMenu = useCallback((e: React.MouseEvent, vault: Vault) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ vault, x: rect.right + 4, y: rect.bottom + 2 });
  }, []);

  const closeMenu = useCallback(() => setMenu(null), []);

  const copyVaultId = useCallback((vault: Vault) => {
    // navigator.clipboard is unavailable on insecure origins (plain-http NAS
    // access) — fall back to the legacy path so the action still works.
    const write = navigator.clipboard?.writeText(vault.id);
    if (write) {
      write.catch(() => {});
    } else {
      const el = document.createElement('textarea');
      el.value = vault.id;
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      el.remove();
    }
    setCopyHint(true);
    if (copyHintTimer.current) clearTimeout(copyHintTimer.current);
    copyHintTimer.current = setTimeout(() => setCopyHint(false), 1600);
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    const id = deleteTarget.id;
    setDeleteTarget(null);
    await onDelete(id);
  }, [deleteTarget, onDelete]);

  const handleCancelDelete = useCallback(() => {
    setDeleteTarget(null);
  }, []);

  // ── 搜索 + 键盘（库多时才出现搜索框，见 VAULT_LIST_SEARCH_THRESHOLD）──
  // query 是输入框的即时值；committed 是实际拿来筛选的值——两者分开是为了
  // 输入法组字期间（compositionstart..compositionend）不触发筛选。
  const [query, setQuery] = useState('');
  const [committed, setCommitted] = useState('');
  const [cursor, setCursor] = useState<number | null>(null);
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const many = vaults.length > VAULT_LIST_SEARCH_THRESHOLD;
  const searching = committed.trim() !== '';
  // 「最近使用」一段：只在库多且没在搜索时出现（搜索状态下全部行都是结果，分段没意义）。
  const recentIds = useRecentVaultIds();
  const sorted = useMemo(() => sortVaultsByName(vaults), [vaults]);
  const recent = useMemo(
    () => (many && !searching ? pickRecentVaults(vaults, recentIds) : []),
    [many, searching, vaults, recentIds],
  );
  // 下标空间 = 「最近使用」在前、「全部」在后；键盘 cursor 直接索引这个数组。
  const rows = useMemo(
    () => (searching ? searchVaults(vaults, committed) : [...recent, ...sorted]),
    [searching, vaults, committed, recent, sorted],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (rows.length === 0) return;
        setCursor((c) => (c === null ? 0 : Math.min(c + 1, rows.length - 1)));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (rows.length === 0) return;
        setCursor((c) => (c === null ? rows.length - 1 : Math.max(c - 1, 0)));
      } else if (e.key === 'Enter') {
        const row = cursor !== null ? rows[cursor] : undefined;
        if (row) onSelect(row.id);
      } else if (e.key === 'Escape') {
        // 有搜索词时 Esc 只清空搜索（别把整个管理器一起关了）；空串时不拦截，
        // 让 VaultManagerModal 的 document 级 Esc 关闭逻辑接管。
        if (committed !== '') {
          e.stopPropagation();
          setQuery('');
          setCommitted('');
        }
      }
    },
    [rows, cursor, committed, onSelect],
  );

  // 打开管理器即聚焦搜索框（库多时）。
  useEffect(() => {
    if (many) inputRef.current?.focus();
  }, [many]);
  // 搜索词变化：高亮回到第一行（清空则取消高亮），列表滚回顶部。
  useEffect(() => {
    setCursor(searching ? 0 : null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [committed, searching]);
  // 行集变化（筛选/增删库）：把高亮夹回有效范围，没有行就取消高亮。
  useEffect(() => {
    setCursor((c) => (c === null || rows.length === 0 ? null : Math.min(c, rows.length - 1)));
  }, [rows]);
  // 高亮移动：跟随滚入可视区（不翻页，只贴最近边）。两段行类名不同，都要认。
  useEffect(() => {
    if (cursor === null) return;
    bodyRef.current?.querySelector('.vm-vault-item.is-cursor, .vm-vault-recent.is-cursor')?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const renderItem = (vault: Vault, index: number, recentRow: boolean) => (
    <div
      key={vault.id}
      className={`${recentRow ? 'vm-vault-recent' : 'vm-vault-item'}${vault.id === activeVaultId ? ' is-active' : ''}${cursor === index ? ' is-cursor' : ''}`}
      data-testid={recentRow ? 'vault-recent-item' : undefined}
      title={vault.path}
      onClick={() => {
        onSelect(vault.id);
        // 库多时点完一行把焦点放回搜索框，方便继续搜索/键盘操作。
        if (many) inputRef.current?.focus();
      }}
    >
      <div className="vm-vault-name">{vault.name}</div>
      {vault.pathMissing ? (
        <div className="vm-vault-missing-badge" data-testid="vault-path-missing-badge">
          {t('vault.pathMissingBadge')}
        </div>
      ) : (
        <div className="vm-vault-folder">{vaultFolderHint(vault.path)}</div>
      )}
      <button
        type="button"
        className="vm-vault-more"
        data-testid="vault-more-btn"
        aria-haspopup="menu"
        aria-label={t('vault.more')}
        title={t('vault.more')}
        onClick={(e) => openMenu(e, vault)}
      >
        <MoreIcon size={15} />
      </button>
    </div>
  );

  const menuItems = useCallback(
    (vault: Vault): MenuItem[] => [
      {
        label: t('vault.copyId'),
        testid: 'vault-menu-copy-id',
        icon: <CopyIcon size={15} />,
        onClick: () => copyVaultId(vault),
      },
      ...(canReveal
        ? [
            {
              label: t('vault.revealInFolder'),
              testid: 'vault-menu-reveal',
              icon: <FolderIcon size={15} />,
              onClick: () => revealInFolder(vault.path, vault.path),
            },
          ]
        : []),
      { divider: true },
      {
        label: t('vault.remove'),
        testid: 'vault-menu-remove',
        icon: <TrashIcon size={15} />,
        danger: true,
        onClick: () => setDeleteTarget(vault),
      },
    ],
    [t, canReveal, copyVaultId],
  );

  return (
    <aside className="vm-list">
      {many ? (
        <div className="vm-search">
          <input
            ref={inputRef}
            className="vm-search-input"
            data-testid="vault-search-input"
            placeholder={t('vault.searchPlaceholder')}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => { setQuery(e.currentTarget.value); if (!composing.current) setCommitted(e.currentTarget.value); }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={(e) => { composing.current = false; setCommitted(e.currentTarget.value); }}
            onKeyDown={handleKeyDown}
          />
        </div>
      ) : (
        <div className="vm-list-header">{t('vault.listHeader')}</div>
      )}
      <div className="vm-list-body" ref={bodyRef}>
        {vaults.length === 0 && (
          <div className="vm-list-empty">
            <div><FolderIcon size={32} /></div>
            <p>{t('vault.listEmpty')}</p>
          </div>
        )}
        {searching && rows.length === 0 ? (
          <div className="vm-search-empty" data-testid="vault-search-empty">
            {t('vault.searchEmpty', { q: committed.trim() })}
            <span>{t('vault.searchEmptyHint')}</span>
          </div>
        ) : (
          <>
            {searching && <div className="vm-sec">{t('vault.searchCount', { n: rows.length })}</div>}
            {!searching && many && recent.length > 0 && (
              <div className="vm-sec">
                {t('vault.recent')}
                <span>{recent.length}</span>
              </div>
            )}
            {recent.map((v, i) => renderItem(v, i, true))}
            {!searching && many && (
              <div className="vm-sec">
                {t('vault.listHeader')}
                <span>{vaults.length}</span>
              </div>
            )}
            {rows.slice(recent.length).map((v, i) => renderItem(v, recent.length + i, false))}
          </>
        )}
      </div>

      {menu && (
        <ContextMenu items={menuItems(menu.vault)} position={{ x: menu.x, y: menu.y }} onClose={closeMenu} />
      )}

      {copyHint && (
        <div className="vm-copy-hint" role="status" data-testid="vault-copy-hint">
          {t('vault.idCopied')}
        </div>
      )}

      <ConfirmDialog
        show={!!deleteTarget}
        title={t('vault.removeTitle')}
        message={
          deleteTarget
            ? t('vault.removeMessage', { name: deleteTarget.name, path: deleteTarget.path })
            : ''
        }
        confirmLabel={t('vault.remove')}
        danger
        onConfirm={handleConfirmDelete}
        onCancel={handleCancelDelete}
      />
    </aside>
  );
}
