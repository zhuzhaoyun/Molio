import { useState } from 'react';
import { useI18n } from '../i18n';

interface Trial<T> {
  next: T;
  question: string;
  explanation: string;
  direction: number;
}

// Keep feedback only while the displayed state is the trial that was answered.
export function SandboxPrediction<T>({ state, trial, apply }: {
  state: T; trial: Trial<T> | null; apply: (next: T) => void;
}) {
  const { t } = useI18n();
  const [answer, setAnswer] = useState<{ target: T; correct: boolean; explanation: string }>();
  if (answer && state === answer.target) {
    return (
      <div className="sandbox-predict" data-testid="sandbox-feedback" role="status">
        <strong>{t(answer.correct ? 'sandbox.correct' : 'sandbox.review')}</strong> {answer.explanation}
        <button type="button" onClick={() => setAnswer(undefined)}>{t('sandbox.again')}</button>
      </div>
    );
  }
  if (!trial) return null;
  const choose = (sign: number) => {
    setAnswer({ target: trial.next, correct: sign === Math.sign(trial.direction), explanation: trial.explanation });
    apply(trial.next);
  };
  return (
    <div className="sandbox-predict" data-testid="sandbox-predict">
      <div>{trial.question}</div>
      {['smaller', 'same', 'larger'].map((key, i) => (
        <button key={key} type="button" data-testid={'sandbox-predict-' + key}
          onClick={() => choose(i - 1)}>{t('sandbox.' + key)}</button>
      ))}
    </div>
  );
}
