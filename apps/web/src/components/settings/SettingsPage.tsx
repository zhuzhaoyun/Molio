import { BrandLogo } from '../BrandLogo';
import '../../styles/preferences.css';
import { useSearchParams } from 'react-router-dom';
import { RuntimesPanel } from './RuntimesPanel';
import { ChannelsPanel } from './ChannelsPanel';
import { SkillsPanel } from './SkillsPanel';
import { useI18n } from '../../i18n';
import { LanguageSettings } from './LanguageSettings';
import { OfflineSettings } from './OfflineSettings';
import { ThemeSettings } from './ThemeSettings';
import { DynamicInteractionSettings } from './DynamicInteractionSettings';
import { VaultSwitchWindowSettings } from './VaultSwitchWindowSettings';
import { StorageSettings } from './StorageSettings';
import { UpdateSettings } from './UpdateSettings';

type Tab = 'general' | 'runtimes' | 'skills' | 'channels' | 'storage';

export function SettingsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab');
  const activeTab: Tab =
    tab === 'storage' || tab === 'runtimes' || tab === 'skills' || tab === 'channels' ? tab : 'general';
  const setActiveTab = (value: Tab) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'general') next.delete('tab');
    else next.set('tab', value);
    setSearchParams(next, { replace: true });
  };

  const tabs: [Tab, string][] = [
    ['general', 'settings.tabGeneral'],
    ['runtimes', 'settings.tabRuntimes'],
    ['skills', 'settings.tabSkills'],
    ['channels', 'settings.tabChannels'],
    ['storage', 'storage.title'],
  ];

  return (
    <div className="settings-shell preferences">
      <header className="settings-header">
        <div className="preferences-width preferences-nav">
          <h1 className="settings-header__title">
            <BrandLogo alt="" />
            {t('settings.title')}
          </h1>
          <nav className="settings-tab-nav" aria-label={t('settings.title')}>
            {tabs.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`settings-tab-btn${activeTab === key ? ' is-active' : ''}`}
                aria-pressed={activeTab === key}
                data-testid={'settings-tab-' + key}
                onClick={() => setActiveTab(key)}
              >
                {t(label)}
              </button>
            ))}
          </nav>
        </div>
      </header>
      <div className="settings-content" key={activeTab}>
        <div className="preferences-width">
          {activeTab === 'general' && (
            <>
              <h2 className="rt-section-title">{t('settings.preferences')}</h2>
              <div className="preferences-group" data-testid="settings-preferences">
                <LanguageSettings />
                <ThemeSettings />
                <DynamicInteractionSettings />
                <VaultSwitchWindowSettings />
              </div>
              <OfflineSettings />
              <UpdateSettings />
            </>
          )}
          {activeTab === 'runtimes' && <RuntimesPanel />}
          {activeTab === 'skills' && <SkillsPanel />}
          {activeTab === 'channels' && <ChannelsPanel />}
          {activeTab === 'storage' && <StorageSettings />}
        </div>
      </div>
    </div>
  );
}
