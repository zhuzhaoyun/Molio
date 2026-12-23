import { useState } from 'react';
import { useI18n } from '../../i18n';
import { FeishuChannelPanel } from '../channels/FeishuChannelPanel';
import { WeixinChannelPanel } from '../channels/WeixinChannelPanel';

type ChannelId = 'weixin' | 'feishu' | 'wecom';

interface ChannelItem {
  id: ChannelId;
  titleKey: string;
  descKey: string;
  statusKey: string;
  available: boolean;
}

const CHANNELS: ChannelItem[] = [
  {
    id: 'weixin',
    titleKey: 'channels.weixin.title',
    descKey: 'channels.weixin.desc',
    statusKey: 'channels.status.available',
    available: true,
  },
  {
    id: 'feishu',
    titleKey: 'channels.feishu.title',
    descKey: 'channels.feishu.desc',
    statusKey: 'channels.status.available',
    available: true,
  },
  {
    id: 'wecom',
    titleKey: 'channels.wecom.title',
    descKey: 'channels.wecom.desc',
    statusKey: 'channels.status.planned',
    available: false,
  },
];

export function ChannelsPanel() {
  const { t } = useI18n();
  const [active, setActive] = useState<ChannelId | null>(null);

  return (
    <div className="channels-shell">
      <h2 className="rt-section-title">{t('channels.listLabel')}</h2>
      <div className="preferences-group" aria-label={t('channels.listLabel')}>
        {CHANNELS.map((channel) => {
          const expanded = active === channel.id;
          return (
            <section className="channel-item" key={channel.id}>
              <div className="preference-row">
                <div>
                  <h3>{t(channel.titleKey)}</h3>
                  <p className="settings-choice-hint">{t(channel.descKey)}</p>
                </div>
                {channel.available ? (
                  <button
                    className="rt-btn"
                    data-testid={'channel-' + channel.id}
                    aria-expanded={expanded}
                    onClick={() => setActive(expanded ? null : channel.id)}
                  >
                    {t(expanded ? 'settings.collapse' : 'settings.configure')}
                  </button>
                ) : (
                  <span className="channels-empty-state">{t(channel.statusKey)}</span>
                )}
              </div>
              {expanded && (channel.id === 'weixin' ? <WeixinChannelPanel /> : <FeishuChannelPanel />)}
            </section>
          );
        })}
      </div>
    </div>
  );
}
