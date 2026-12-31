import { useId } from 'react';
import { useI18n } from '../../i18n';
import { openUIAvailable, setOpenUIEnabled, useOpenUIPreference } from '../../utils/openUIEnabled';

export function DynamicInteractionSettings() {
  const { t } = useI18n();
  const id = useId();
  const { enabled, temporary } = useOpenUIPreference();

  return (
    <section className="preference-row">
      <div>
        <h3 id={id}>{t('settings.dynamicInteraction')}</h3>
        <p id={id + '-hint'} className="settings-choice-hint">
          {t(openUIAvailable ? 'settings.dynamicInteractionHint' : 'settings.dynamicInteractionUnavailable')}
        </p>
        {temporary && openUIAvailable && (
          <p role="status" data-testid="dynamic-interaction-temporary" className="settings-choice-hint">
            {t('settings.dynamicInteractionTemporary')}
          </p>
        )}
      </div>
      <div className="settings-choice-pills" role="group" aria-labelledby={id}
        aria-describedby={id + '-hint'} data-testid="setting-dynamic-interaction">
        {(['on', 'off'] as const).map(value => {
          const active = enabled === (value === 'on');
          return <button key={value} type="button" data-testid={'dynamic-interaction-' + value}
            disabled={!openUIAvailable} aria-pressed={active}
            className={'settings-choice-pill' + (active ? ' is-active' : '')}
            onClick={() => setOpenUIEnabled(value === 'on')}>
            {t(value === 'on' ? 'settings.dynamicInteractionOn' : 'settings.dynamicInteractionOff')}
          </button>;
        })}
      </div>
    </section>
  );
}
