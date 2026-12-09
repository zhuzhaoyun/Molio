/**
 * Knowledge Base modals — Vault Switcher, Add Vault, Import Knowledge,
 * plus generic InputDialog and ConfirmDialog (replacing window.prompt / window.confirm).
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { FolderInputIcon, FileIcon, PackageIcon, WarningIcon } from '../icons';
import type { Vault } from '@molio/contracts';
import { MAX_IMPORT_FILE_SIZE } from '@molio/contracts';
import { api } from '../../api/client';
import { useI18n } from '../../i18n';

// ═══════════════════════════════════════════
// Vault Switcher Modal
// ═══════════════════════════════════════════

interface VaultSwitcherModalProps {
  show: boolean;
  vaults: Vault[];
  activeVaultId: string | null;
  onClose: () => void;
  onSelect: (id: string) => void;
  onAddVault: () => void;
  onImport: () => void;
}

export function VaultSwitcherModal({
  show,
  vaults,
  activeVaultId,
  onClose,
  onSelect,
  onAddVault,
  onImport,
}: VaultSwitcherModalProps) {
  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="kb-modal">
        <div className="kb-modal-header">
          <h2>Switch Knowledge Vault</h2>
          <button className="kb-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="kb-modal-body">
          <div style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
              Available Vaults
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {vaults.map((vault) => (
                <div
                  key={vault.id}
                  className={`kb-vault-option ${vault.id === activeVaultId ? 'is-active' : ''}`}
                  onClick={() => onSelect(vault.id)}
                >
                  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ flexShrink: 0, opacity: 0.6 }}>
                    <rect x="2" y="3" width="12" height="10" rx="1.5" />
                    <path d="M2 7h12" />
                    <circle cx="5" cy="10" r="0.8" fill="currentColor" />
                  </svg>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>{vault.name}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {vault.path}{vault.fileCount !== undefined && ` · ${vault.fileCount} files`}
                    </div>
                  </div>
                  {vault.id === activeVaultId && (
                    <span style={{ color: 'var(--accent)', fontSize: 14 }}>✓</span>
                  )}
                </div>
              ))}
              {vaults.length === 0 && (
                <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                  No vaults yet. Add one to get started.
                </div>
              )}
            </div>
          </div>
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, display: 'flex', gap: 6 }}>
            <button className="kb-btn" onClick={() => { onClose(); onAddVault(); }} style={{ flex: 1, justifyContent: 'center' }}>
              <span style={{ fontSize: 15 }}>+</span> Add Vault...
            </button>
            <button className="kb-btn kb-btn-primary" onClick={() => { onClose(); onImport(); }} style={{ flex: 1, justifyContent: 'center' }}>
              <FolderInputIcon size={14} /> Import
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// COSE Extension Install Prompt
// ═══════════════════════════════════════════

interface CoseInstallPromptProps {
  show: boolean;
  onClose: () => void;
}

export function CoseInstallPrompt({ show, onClose }: CoseInstallPromptProps) {
  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="kb-modal" style={{ width: 420 }}>
        <div className="kb-modal-header">
          <h2>需要安装 COSE 扩展</h2>
          <button className="kb-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="kb-modal-body">
          <p style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.6, marginBottom: 12 }}>
            发布功能依赖 <strong>COSE</strong> Chrome 扩展（全平台分发工具）。
            请先在 Chrome 浏览器中安装该扩展，然后重新点击发布按钮。
          </p>
          <div style={{ padding: '12px 14px', background: 'var(--bg-subtle)', borderRadius: 'var(--radius-sm)', fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 4 }}>
            <div style={{ marginBottom: 6 }}><PackageIcon size={14} /> 安装方式：</div>
            <ol style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
              <li>打开 Chrome 应用商店搜索 <strong>COSE</strong></li>
              <li>或访问 <a href="https://github.com/doocs/cose" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>github.com/doocs/cose</a></li>
              <li>安装后刷新本页面</li>
            </ol>
          </div>
        </div>
        <div className="kb-modal-footer">
          <button className="kb-btn kb-btn-primary" onClick={onClose} style={{ width: '100%', justifyContent: 'center' }}>
            我知道了
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Add Vault Modal
// ═══════════════════════════════════════════

interface AddVaultModalProps {
  show: boolean;
  onClose: () => void;
  onCreate: (name: string, path: string, description?: string) => Promise<void>;
}

export function AddVaultModal({ show, onClose, onCreate }: AddVaultModalProps) {
  const [name, setName] = useState('');
  const [vaultPath, setVaultPath] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSave = useCallback(async () => {
    if (!name.trim() || !vaultPath.trim()) return;
    setSaving(true);
    try {
      await onCreate(name.trim(), vaultPath.trim(), description.trim() || undefined);
      setName('');
      setVaultPath('');
      setDescription('');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to create vault');
    } finally {
      setSaving(false);
    }
  }, [name, vaultPath, description, onCreate]);

  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="kb-modal">
        <div className="kb-modal-header">
          <h2>Add Knowledge Vault</h2>
          <button className="kb-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="kb-modal-body">
          <div className="kb-form-field">
            <label htmlFor="vaultName">Vault Name</label>
            <input
              type="text"
              id="vaultName"
              placeholder="e.g., project-docs"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="kb-form-field">
            <label htmlFor="vaultPath">Folder Path</label>
            <div className="kb-form-row">
              <input
                type="text"
                id="vaultPath"
                placeholder="C:\Users\name\Documents\my-wiki"
                value={vaultPath}
                onChange={(e) => setVaultPath(e.target.value)}
              />
            </div>
            <div className="kb-form-hint">Select an existing folder or create a new one</div>
          </div>
          <div className="kb-form-field">
            <label htmlFor="vaultDesc">Description (optional)</label>
            <input
              type="text"
              id="vaultDesc"
              placeholder="Brief description of this vault"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        </div>
        <div className="kb-modal-footer">
          <button className="kb-btn kb-btn-ghost" onClick={onClose}>Cancel</button>
          <button
            className="kb-btn kb-btn-primary"
            onClick={handleSave}
            disabled={saving || !name.trim() || !vaultPath.trim()}
          >
            {saving ? 'Creating...' : 'Add Vault'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Import Knowledge Modal
// ═══════════════════════════════════════════

/** Result returned by the daemon's import-files API (also used for local error reporting). */
export interface ImportApiResult {
  imported: string[];
  renamed: Array<{ from: string; to: string }>;
  skipped: string[];
  errors: Array<{ file: string; reason: string }>;
  /** Conflict files when conflict: "ask" — present ONLY when conflicts detected. */
  conflicts?: Array<{ file: string; reason: string }>;
}

interface ImportModalProps {
  show: boolean;
  vaultName: string;
  vaultId: string;
  onClose: () => void;
  /** Called after import completes (including conflicts). The caller receives the files so it can
   *  store them for conflict retry — the modal clears its own file state immediately after. */
  onImportComplete?: (result: ImportApiResult, files: File[], targetDir: string, oversizedCount?: number) => void;
}

interface ImportedFile {
  name: string;
  size: number;
  /** If set, the file was rejected and this explains why. */
  error?: string;
}

export function ImportModal({ show, vaultName, vaultId, onClose, onImportComplete }: ImportModalProps) {
  const { t } = useI18n();
  const [files, setFiles] = useState<ImportedFile[]>([]);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const rawFiles = useRef<File[]>([]);

  const handleFiles = useCallback((fileList: FileList | null) => {
    if (!fileList) return;
    const MAX_FILE_SIZE = MAX_IMPORT_FILE_SIZE;
    const validExts = [
      '.md', '.pdf', '.txt', '.docx', '.doc', '.html', '.htm',
      '.pptx', '.ppt', '.xlsx', '.xls',
      '.json', '.yaml', '.yml',
      '.xmind',
      '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico',
    ];
    const newFiles: ImportedFile[] = [];
    const skippedFiles: string[] = [];

    for (const file of Array.from(fileList)) {
      if (files.find((f) => f.name === file.name)) continue;
      const ext = '.' + file.name.split('.').pop()?.toLowerCase();
      if (!validExts.includes(ext)) continue;
      if (file.size > MAX_FILE_SIZE) {
        skippedFiles.push(file.name);
        newFiles.push({ name: file.name, size: file.size, error: '文件过大（>100MB）' });
        continue;
      }
      newFiles.push({ name: file.name, size: file.size });
      rawFiles.current.push(file);
    }

    setFiles((prev) => [...prev, ...newFiles]);
  }, [files]);

  const removeFile = useCallback((index: number) => {
    setFiles((prev) => {
      const next = prev.filter((_, i) => i !== index);
      // Keep only the last-added raw File for each name still in next
      const nextNames = new Set(next.map((f) => f.name));
      rawFiles.current = rawFiles.current
        .filter((rf) => nextNames.has(rf.name))
        .reduceRight((acc, rf) => {
          // reduceRight + unshift keeps last occurrence per name
          if (!acc.some((existing) => existing.name === rf.name)) {
            acc.unshift(rf);
          }
          return acc;
        }, [] as File[]);
      return next;
    });
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.currentTarget.classList.add('kb-dropzone-active');
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.currentTarget.classList.remove('kb-dropzone-active');
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.currentTarget.classList.remove('kb-dropzone-active');
    handleFiles(e.dataTransfer.files);
  }, [handleFiles]);

  const handleImport = useCallback(async () => {
    const validFiles = files.filter((f) => !f.error);
    if (validFiles.length === 0) return;
    setImporting(true);
    const oversizedCount = files.filter((f) => !!f.error).length;
    const importingFiles = rawFiles.current.filter((rf) => validFiles.some((f) => f.name === rf.name));
    try {
      const result = await api.importFiles(vaultId, importingFiles, '', 'ask');
      onImportComplete?.(result, importingFiles, '', oversizedCount);
      setFiles([]);
      rawFiles.current = [];
      onClose();
    } catch (err) {
      onImportComplete?.(
        {
          imported: [],
          renamed: [],
          skipped: [],
          errors: [{ file: '', reason: err instanceof Error ? err.message : 'Import failed' }],
        },
        [],
        '',
        oversizedCount,
      );
      setFiles([]);
      rawFiles.current = [];
      onClose();
    } finally {
      setImporting(false);
    }
  }, [files, vaultId, onImportComplete, onClose]);

  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="kb-modal" style={{ width: 500 }}>
        <div className="kb-modal-header">
          {/* 带上库名——用户最需要确认的正是「这些文件会落到哪儿」 */}
          <h2>{vaultName ? t('kb.importTitleInto', { name: vaultName }) : t('kb.importTitle')}</h2>
          <button className="kb-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="kb-modal-body">
          {/* Drop zone */}
          <div
            className="kb-dropzone"
            onClick={() => fileInputRef.current?.click()}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <div style={{ marginBottom: 8, opacity: 0.4 }}><PackageIcon size={32} /></div>
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text)', marginBottom: 4 }}>
              {t('kb.importDropHint')}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {t('kb.importFormats')}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".md,.pdf,.txt,.docx,.doc,.html,.htm,.pptx,.ppt,.xlsx,.xls,.json,.yaml,.yml,.xmind,.png,.jpg,.jpeg,.gif,.svg,.webp,.bmp,.ico"
              style={{ display: 'none' }}
              onChange={(e) => handleFiles(e.target.files)}
            />
          </div>

          {/* Selected files */}
          {files.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>
                {t('kb.importSelected')}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 140, overflowY: 'auto' }}>
                {files.map((f, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', background: f.error ? 'var(--bg-warning, rgba(255,200,50,0.12))' : 'var(--bg-subtle)', borderRadius: 'var(--radius-sm)', fontSize: 12.5 }}>
                    <span>{f.error ? <WarningIcon size={13} /> : <FileIcon size={13} />}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: f.error ? 'var(--text-muted)' : 'var(--text)' }}>{f.name}</span>
                    {f.error ? (
                      <span style={{ fontSize: 10.5, color: 'var(--accent)', flexShrink: 0, fontWeight: 500 }}>{f.error}</span>
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--text-faint)', flexShrink: 0 }}>{(f.size / 1024).toFixed(1)} KB</span>
                    )}
                    <button
                      onClick={() => removeFile(i)}
                      style={{ width: 18, height: 18, padding: 0, border: 'none', background: 'transparent', borderRadius: 4, color: 'var(--text-faint)', cursor: 'pointer', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      &times;
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="kb-modal-footer">
          <button className="kb-btn kb-btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
          <button
            className="kb-btn kb-btn-primary"
            data-testid="kb-import-submit"
            onClick={handleImport}
            disabled={files.filter((f) => !f.error).length === 0 || importing}
          >
            {importing ? t('kb.importing') : t('kb.importFiles')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Input Dialog (replaces window.prompt)
// ═══════════════════════════════════════════

interface InputDialogProps {
  show: boolean;
  title: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}

export function InputDialog({
  show,
  title,
  label,
  defaultValue = '',
  placeholder,
  confirmLabel = '确定',
  onConfirm,
  onCancel,
}: InputDialogProps) {
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);

  // Sync defaultValue and auto-select when dialog opens
  useEffect(() => {
    if (show) {
      setValue(defaultValue);
      // Select all text after a tick so the input is mounted
      setTimeout(() => inputRef.current?.select(), 50);
    }
  }, [show, defaultValue]);

  const handleConfirm = useCallback(() => {
    if (value.trim()) onConfirm(value.trim());
  }, [value, onConfirm]);

  // Enter to confirm, Escape to cancel
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirm();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  }, [handleConfirm, onCancel]);

  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="kb-modal" style={{ width: 400 }}>
        <div className="kb-modal-header">
          <h2>{title}</h2>
          <button className="kb-modal-close" onClick={onCancel}>&times;</button>
        </div>
        <div className="kb-modal-body">
          <div className="kb-form-field">
            <label>{label}</label>
            <input
              ref={inputRef}
              type="text"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              autoFocus
            />
          </div>
        </div>
        <div className="kb-modal-footer">
          <button className="kb-btn kb-btn-ghost" onClick={onCancel}>取消</button>
          <button
            className="kb-btn kb-btn-primary"
            onClick={handleConfirm}
            disabled={!value.trim()}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════
// Confirm Dialog (replaces window.confirm)
// ═══════════════════════════════════════════

interface ConfirmDialogProps {
  show: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  /** Optional third button (e.g. "排队等完成") rendered between 取消 and confirm. */
  tertiaryLabel?: string;
  onTertiary?: () => void;
  danger?: boolean;
  /** Hide the 取消 button — for informational dialogs whose only action is to
   *  dismiss (two buttons with identical outcomes read as a choice that isn't). */
  hideCancel?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  show,
  title,
  message,
  confirmLabel = '确定',
  tertiaryLabel,
  onTertiary,
  danger = false,
  hideCancel = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  // Escape to cancel
  useEffect(() => {
    if (!show) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [show, onCancel]);

  if (!show) return null;

  return (
    <div className={`kb-overlay ${show ? 'show' : ''}`} data-testid="confirm-dialog" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="kb-modal" style={{ width: 400 }}>
        <div className="kb-modal-header">
          <h2>{title}</h2>
          <button className="kb-modal-close" onClick={onCancel}>&times;</button>
        </div>
        <div className="kb-modal-body">
          <p style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.6, margin: 0 }}>
            {message}
          </p>
        </div>
        <div className="kb-modal-footer">
          {!hideCancel && (
            <button className="kb-btn kb-btn-ghost" onClick={onCancel}>取消</button>
          )}
          {tertiaryLabel && onTertiary && (
            <button className="kb-btn kb-btn-ghost" onClick={onTertiary}>{tertiaryLabel}</button>
          )}
          <button
            className={`kb-btn ${danger ? 'kb-btn-danger' : 'kb-btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
