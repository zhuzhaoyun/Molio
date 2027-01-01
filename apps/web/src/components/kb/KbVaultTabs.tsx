/**
 * Harness-only quick vault switcher — every registered vault stays visible as a
 * tab above the file tree so switching is a single click (no manager modal).
 * The existing manager remains reachable through the trailing "⋯" button.
 */
import { useEffect, useRef } from 'react';
import type { Vault } from '@molio/contracts';
import { useI18n } from '../../i18n';

interface KbVaultTabsProps {
  vaults: Vault[];
  activeVaultId: string | null;
  onSelect: (id: string) => void;
  onManage: () => void;
}

export function KbVaultTabs({ vaults, activeVaultId, onSelect, onManage }: KbVaultTabsProps) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const active = activeRef.current;
    if (!list || !active) return;
    const listRect = list.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.left < listRect.left) list.scrollLeft -= listRect.left - activeRect.left;
    else if (activeRect.right > listRect.right) list.scrollLeft += activeRect.right - listRect.right;
  }, [activeVaultId, vaults.length]);
  if (!vaults.length) return null;
  return (
    <div className="kb-vault-tabs" data-testid="kb-vault-tabs">
      <div ref={listRef} className="kb-vault-tabs__list" role="tablist" aria-label={t('kb.switchVault')}>
        {vaults.map((vault) => {
          const active = vault.id === activeVaultId;
          const name = vault.name || t('kb.noVaultSelected');
          return (
            <button
              key={vault.id}
              ref={active ? activeRef : undefined}
              type="button"
              role="tab"
              aria-selected={active}
              className={`kb-vault-tab${active ? ' is-active' : ''}`}
              data-testid="kb-vault-tab"
              data-vault-id={vault.id}
              data-missing={vault.pathMissing ? 'true' : undefined}
              title={vault.path ? `${name} · ${vault.path}` : name}
              onClick={() => { if (!active) onSelect(vault.id); }}
            >
              <span className="kb-vault-tab__name">{name}</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        className="kb-vault-tabs__manage"
        data-testid="kb-vault-tabs-manage"
        aria-label={t('vault.listHeader')}
        title={t('vault.listHeader')}
        onClick={onManage}
      >
        ⋯
      </button>
    </div>
  );
}
