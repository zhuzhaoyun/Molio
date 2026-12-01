import { vaultDirectoryPicker } from '../../utils/vaultDirectoryPicker';
/**
 * Obsidian-style Vault Manager — modal overlay.
 *
 * A full-screen modal that covers the entire page.
 * Left side: list of existing vaults.
 * Right side: branding + actions (Create / Open local vault).
 *
 * State machine:
 *   'list'    → show vault list + action panel
 *   'create'  → show create vault form
 */

import { useCallback, useEffect, useState } from 'react';
import type { Vault } from '@molio/contracts';
import { useI18n } from '../../i18n';
import { VaultList } from './VaultList';
import { VaultActionPanel } from './VaultActionPanel';
import { CreateVaultForm } from './CreateVaultForm';
import { VaultMissingCard } from './VaultMissingCard';
import { ConfirmDialog } from './KbModals';

export type VaultManagerView = 'list' | 'create' | 'open';

interface VaultManagerModalProps {
  show: boolean;
  vaults: Vault[];
  activeVaultId: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
  onCreate: (name: string, path: string, description?: string) => Promise<void>;
  onOpen: (path: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** Fired after an external source root is mounted/unmounted, so the page can
   *  refresh the file tree (the new `external/<label>` node). */
  onExternalRootsChanged?: () => void;
  /** 当前选中库的失效旧路径（vault.pathMissing）：非空时右栏就地换成补救面板。
   *  用户旅程（#447 review）：点击失效库行 → 就地切换且弹层不收起——补救必须
   *  发生在弹层里，藏在弹层后面的文件面板等于没做。 */
  missingVaultPath?: string | null;
  /** 迁移请求在途（按钮禁用防重复提交）。 */
  relocating?: boolean;
  /** 迁移失败文案（daemon 拒绝原因原样透出）。 */
  relocateError?: string | null;
  /** 提交新路径（原生选择器选出 / 内联输入框输入都走这里）。 */
  onRelocateSubmit?: (path: string) => void;
  /** 重试：refreshVaults + refreshTree（文件夹挪回原位即可恢复）。 */
  onRetryMissingVault?: () => void;
  /** 移除失效库注册——弹层内部先二次确认再回调（页级确认弹层会被 vm-overlay 挡住）。 */
  onRemoveMissingVault?: () => void;
}

export function VaultManagerModal({
  show,
  vaults,
  activeVaultId,
  onClose,
  onSelect,
  onCreate,
  onOpen,
  onDelete,
  onExternalRootsChanged,
  missingVaultPath = null,
  relocating = false,
  relocateError = null,
  onRelocateSubmit,
  onRetryMissingVault,
  onRemoveMissingVault,
}: VaultManagerModalProps) {
  const [view, setView] = useState<VaultManagerView>('list');
  const [creating, setCreating] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [removeMissingConfirm, setRemoveMissingConfirm] = useState(false);
  const { t } = useI18n();
  const missingVaultName = vaults.find((v) => v.id === activeVaultId)?.name ?? '';

  /**
   * Both "open" entry points (native picker + browser form) funnel here so a
   * daemon rejection surfaces in ONE place.
   *
   * Regression (2026-09): the Electron branch's cancel-handling catch also
   * wrapped the `onOpen` call, so a rejected path (e.g. a dot-directory like
   * `.claude`) was reported as "user cancelled" — silent no-op; and the browser
   * form awaited `onOpen` with no catch at all (unhandled rejection, no UI).
   * 「创建仓库」 always showed a message (CreateVaultForm catches), which is why
   * only the open path looked broken.
   */
  const handleOpen = useCallback(
    async (path: string) => {
      setCreating(true);
      try {
        await onOpen(path);
        setView('list');
      } catch (err) {
        setOpenError(err instanceof Error ? err.message : '打开知识库失败');
      } finally {
        setCreating(false);
      }
    },
    [onOpen]
  );

  /** Native picker (Electron) or the inline path form (browser). */
  const handlePickLocal = useCallback(async () => {
    const pick = vaultDirectoryPicker();
    if (!pick) {
      // Browser: show inline path input form
      setView('open');
      return;
    }
    let pickedPath: string | null = null;
    try {
      pickedPath = await pick();
    } catch {
      return; // picker dismissed or failed — nothing to report to the user
    }
    if (pickedPath) await handleOpen(pickedPath);
  }, [handleOpen]);

  // Escape closes the panel — but never on top of the delete confirmation,
  // which is a nested overlay that owns Escape while it is up.
  useEffect(() => {
    if (!show) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-testid="confirm-dialog"]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [show, onClose]);

  const handleCreate = useCallback(
    async (name: string, path: string, description?: string) => {
      setCreating(true);
      try {
        await onCreate(name, path, description);
        setView('list');
      } finally {
        setCreating(false);
      }
    },
    [onCreate]
  );

  const handleBackToList = useCallback(() => setView('list'), []);

  const handleSelect = useCallback(
    (id: string) => {
      setView('list');
      onSelect(id);
    },
    [onSelect]
  );

  if (!show) return null;

  return (
    <div className="vm-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="vm-modal" data-testid="vault-manager-modal">
        {/* Left: Vault List */}
        <div className="vm-modal-left">
          <VaultList
            vaults={vaults}
            activeVaultId={activeVaultId}
            onSelect={handleSelect}
            onDelete={onDelete}
          />
        </div>

        {/* Right: Action Panel / Create Form / Open Form */}
        <div className="vm-modal-right">
          <button
            type="button"
            className="vm-close"
            data-testid="vault-manager-close"
            aria-label="关闭"
            title="关闭"
            onClick={onClose}
          >
            &times;
          </button>
          <div className="vm-panel-body">
            {view === 'list' && missingVaultPath ? (
              /* 选中的库失效：右栏当场给补救——重新定位/重试/移除，全程不离开弹层 */
              <VaultMissingCard
                vaultPath={missingVaultPath}
                relocating={relocating}
                relocateError={relocateError}
                onRelocateSubmit={(p) => onRelocateSubmit?.(p)}
                onRemove={() => setRemoveMissingConfirm(true)}
                onRetry={() => onRetryMissingVault?.()}
              />
            ) : view === 'list' ? (
              <VaultActionPanel
                activeVault={vaults.find((v) => v.id === activeVaultId) ?? null}
                hasVaults={vaults.length > 0}
                onExternalRootsChanged={onExternalRootsChanged}
                onCreate={() => setView('create')}
                onOpenLocal={handlePickLocal}
              />
            ) : view === 'create' ? (
              <CreateVaultForm
                onCreate={handleCreate}
                onCancel={handleBackToList}
                isLoading={creating}
              />
            ) : (
              <OpenVaultForm
                onOpen={handleOpen}
                onCancel={handleBackToList}
                isLoading={creating}
              />
            )}
          </div>
        </div>
      </div>

      {/* Sits outside the modal box but inside the overlay so it stacks above it. */}
      <ConfirmDialog
        show={!!openError}
        title="无法打开知识库"
        message={openError ?? ''}
        confirmLabel="知道了"
        hideCancel
        onConfirm={() => setOpenError(null)}
        onCancel={() => setOpenError(null)}
      />

      {/* 失效库移除的二次确认——必须挂在 overlay 内层：页级确认弹窗会被
          vm-overlay 盖住，点「移除」会像没有任何反应。文案不用通用版（其中的
          「文件仍保留在 {path}」对失效库是失真的——旧路径已经不在了）。 */}
      <ConfirmDialog
        show={removeMissingConfirm}
        title={t('vault.removeTitle')}
        message={t('vault.removeMissingMessage', { name: missingVaultName })}
        confirmLabel={t('vault.remove')}
        danger
        onConfirm={() => {
          setRemoveMissingConfirm(false);
          onRemoveMissingVault?.();
        }}
        onCancel={() => setRemoveMissingConfirm(false)}
      />
    </div>
  );
}

/**
 * Open local vault form — inline path input for browser environments.
 */
function OpenVaultForm({
  onOpen,
  onCancel,
  isLoading,
}: {
  onOpen: (path: string) => Promise<void>;
  onCancel: () => void;
  isLoading: boolean;
}) {
  const [vaultPath, setVaultPath] = useState('');

  const handleSubmit = useCallback(async () => {
    if (!vaultPath.trim()) return;
    await onOpen(vaultPath.trim());
  }, [vaultPath, onOpen]);

  const canSubmit = vaultPath.trim() && !isLoading;

  return (
    <div className="vm-create-form">
      <button className="vm-back-btn" onClick={onCancel}>
        ← 返回
      </button>
      <h2 className="vm-create-title">打开知识库</h2>

      <div className="vm-form-group">
        <label className="vm-form-label">文件夹路径</label>
        <input
          className="vm-form-input"
          type="text"
          placeholder="D:\work\my-vault"
          value={vaultPath}
          onChange={(e) => setVaultPath(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && canSubmit && handleSubmit()}
          autoFocus
        />
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
          输入本地文件夹的完整路径，将该文件夹作为知识库打开
        </p>
      </div>

      <div className="vm-form-actions">
        <button className="vm-submit-btn" onClick={handleSubmit} disabled={!canSubmit}>
          {isLoading ? '打开中...' : '打开'}
        </button>
      </div>
    </div>
  );
}
