/**
 * 知识库失效引导卡 —— vault.pathMissing 时替换文件树区。
 *
 * 「文件夹不在此路径」不是一个报错，是一个可修复的状态：文件都在，只是 Molio
 * 记录的路径旧了。所以这里给三条出路——重新定位（正规出口，保留一切）、重试
 * （也许用户只是把文件夹挪回来了）、移除记录（确实不要这个库了）。
 *
 * Electron 有原生目录选择器 → 点「重新选择」直接弹系统选框；浏览器（NAS/远端）
 * 没有选择器 → 就地展开路径输入框。与 VaultManager 的 open 分流同一手法。
 */
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { vaultDirectoryPicker } from '../../utils/vaultDirectoryPicker';

export interface VaultMissingCardProps {
  /** daemon 注册表里的旧路径——点名给用户看「Molio 在哪找的」。 */
  vaultPath: string;
  /** 提交中（PATCH 在途）：按钮禁用防重复提交。 */
  relocating?: boolean;
  /** 重定位失败的原因（daemon 的 validateVaultPath 文案原样透出）。 */
  relocateError?: string | null;
  /** 提交新路径（原生选择器选出的 / 输入框输入的都走这里）。 */
  onRelocateSubmit: (path: string) => void;
  /** 移除这条失效的库注册（父层负责二次确认）。 */
  onRemove: () => void;
  /** 重试：也许文件夹已经回到原位，或 daemon 侧状态已刷新。 */
  onRetry: () => void;
}

export function VaultMissingCard({
  vaultPath,
  relocating = false,
  relocateError = null,
  onRelocateSubmit,
  onRemove,
  onRetry,
}: VaultMissingCardProps) {
  const { t } = useI18n();
  const [inputOpen, setInputOpen] = useState(false);
  const [value, setValue] = useState('');
  // 能力探测在事件里做也行，但选择器可用性决定「直接弹框 vs 展开输入框」
  // 这两个完全不同的分支，渲染期取一次让分支稳定（函数纯幂等，无副作用）。
  const nativePicker = vaultDirectoryPicker();

  const handleRelocateClick = () => {
    if (nativePicker) {
      void nativePicker().then((picked) => {
        if (picked) onRelocateSubmit(picked);
      }).catch(() => { /* 选择器取消/失败 = 留在原状态 */ });
    } else {
      setInputOpen(true);
    }
  };

  const handleSubmit = () => {
    const trimmed = value.trim();
    if (trimmed) onRelocateSubmit(trimmed);
  };

  return (
    <div className="kb-vault-missing-card" data-testid="kb-vault-missing-card" role="alert">
      <div className="kb-vault-missing-card__icon" aria-hidden="true">
        {/* folder-question：文件夹 + 问号 */}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M13 19H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2" />
          <path d="M17 22v-1a2 2 0 0 1 2-2 2 2 0 0 1 2 2v1" />
          <circle cx="19" cy="15.5" r="0.1" fill="currentColor" stroke="none" />
          <path d="M17 15.2a2.4 2.4 0 1 1 3.4 2.2" />
        </svg>
      </div>
      <h3 className="kb-vault-missing-card__title">{t('kb.vaultMissingTitle')}</h3>
      <p className="kb-vault-missing-card__hint">{t('kb.vaultMissingHint')}</p>
      <div className="kb-vault-missing-card__path" data-testid="kb-vault-missing-path">
        <span className="kb-vault-missing-card__path-label">{t('kb.vaultMissingPathLabel')}</span>
        <code>{vaultPath}</code>
      </div>
      <div className="kb-vault-missing-card__actions">
        <button
          type="button"
          className="kb-btn kb-btn-primary"
          data-testid="kb-vault-missing-relocate"
          disabled={relocating}
          onClick={handleRelocateClick}
        >
          {relocating ? t('kb.vaultMissingRelocating') : t('kb.vaultMissingRelocate')}
        </button>
        <button
          type="button"
          className="kb-btn kb-btn-ghost"
          data-testid="kb-vault-missing-retry"
          disabled={relocating}
          onClick={onRetry}
        >
          {t('kb.vaultMissingRetry')}
        </button>
        <button
          type="button"
          className="kb-btn kb-btn-ghost kb-vault-missing-card__remove"
          data-testid="kb-vault-missing-remove"
          disabled={relocating}
          onClick={onRemove}
        >
          {t('kb.vaultMissingRemove')}
        </button>
      </div>
      {inputOpen && (
        <div className="kb-vault-missing-card__form">
          <input
            className="kb-vault-missing-card__input"
            data-testid="kb-vault-missing-input"
            type="text"
            placeholder={t('kb.vaultMissingRelocatePlaceholder')}
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSubmit()}
          />
          <button
            type="button"
            className="kb-btn kb-btn-primary"
            data-testid="kb-vault-missing-submit"
            disabled={!value.trim() || relocating}
            onClick={handleSubmit}
          >
            {t('kb.vaultMissingRelocateConfirm')}
          </button>
          <button
            type="button"
            className="kb-btn kb-btn-ghost"
            data-testid="kb-vault-missing-cancel"
            onClick={() => setInputOpen(false)}
          >
            {t('kb.vaultMissingCancel')}
          </button>
        </div>
      )}
      {relocateError && (
        <p className="kb-vault-missing-card__error" data-testid="kb-vault-missing-error">{relocateError}</p>
      )}
    </div>
  );
}
