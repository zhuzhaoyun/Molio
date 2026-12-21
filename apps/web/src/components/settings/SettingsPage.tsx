import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { RuntimesPanel } from './RuntimesPanel';
import { ChannelsPanel } from './ChannelsPanel';
import { SkillsPanel } from './SkillsPanel';
import { useI18n } from '../../i18n';
import { LanguageSettings } from './LanguageSettings';
import { VoiceModelSettings } from '../VoiceModelPanel';
import { ThemeSettings } from './ThemeSettings';
import { VaultSwitchWindowSettings } from './VaultSwitchWindowSettings';
import { StorageSettings } from './StorageSettings';
import { UpdateSettings } from './UpdateSettings';

type Tab = 'general' | 'runtimes' | 'skills' | 'channels' | 'storage';

export function SettingsPage() {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const initialTab = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState<Tab>(initialTab === 'storage' ? 'storage' : initialTab === 'runtimes' ? 'runtimes' : 'general');

  return (
    <div className="settings-shell">
      {/* Header */}
      <div className="settings-header">
        <h1 className="settings-header__title">{t('settings.title')}</h1>
      </div>

      {/* Tab Nav */}
      <div className="settings-tab-nav">
        <button
          type="button"
          className={`settings-tab-btn${activeTab === 'general' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('general')}
        >
          {t('settings.tabGeneral')}
        </button>
        <button
          type="button"
          className={`settings-tab-btn${activeTab === 'runtimes' ? ' is-active' : ''}`}
          data-testid="settings-tab-runtimes"
          onClick={() => setActiveTab('runtimes')}
        >
          {t('settings.tabRuntimes')}
        </button>
        <button
          type="button"
          className={`settings-tab-btn${activeTab === 'skills' ? ' is-active' : ''}`}
          data-testid="settings-tab-skills"
          onClick={() => setActiveTab('skills')}
        >
          {t('settings.tabSkills')}
        </button>
        <button
          type="button"
          className={`settings-tab-btn${activeTab === 'channels' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('channels')}
        >
          {t('settings.tabChannels')}
        </button>
        <button type="button" data-testid="settings-tab-storage"
          className={`settings-tab-btn${activeTab === 'storage' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('storage')}>
          {t('storage.title')}
        </button>
      </div>

      {/* Content */}
      <div className="settings-content">
        {activeTab === 'general' && (
          <>
            <LanguageSettings />
            <ThemeSettings />
            <VaultSwitchWindowSettings />
            <VoiceModelSettings />
            <UpdateSettings />
          </>
        )}
        {activeTab === 'runtimes' && <RuntimesPanel />}
        {activeTab === 'skills' && <SkillsPanel />}
        {activeTab === 'channels' && <ChannelsPanel />}
        {activeTab === 'storage' && <StorageSettings />}
      </div>
    </div>
  );
}
