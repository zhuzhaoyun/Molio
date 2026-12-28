import { useI18n } from '../../i18n';

const LANG_OPTIONS = [
  { value: 'zh', label: '中文', testid: 'lang-zh' },
  { value: 'en', label: 'English', testid: 'lang-en' },
] as const;

export function LanguageSettings() {
  const { t, locale, setLocale } = useI18n();

  return (
    <section className="preference-row">
      <h3>{t('settings.language')}</h3>
      <div className="settings-choice-pills">
        {LANG_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            data-testid={opt.testid}
            aria-pressed={locale === opt.value}
            className={`settings-choice-pill${locale === opt.value ? ' is-active' : ''}`}
            onClick={() => setLocale(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </section>
  );
}
