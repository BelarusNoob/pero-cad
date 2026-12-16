import { Camera, Check, LoaderCircle, Ruler } from 'lucide-react';
import { ClarificationDialog } from './ClarificationDialog';
import { useId } from 'react';
import { quantity } from './format';
import type { DimensionPrompt, DimensionReview, ReviewDimension, ReviewSubmission } from './types';

const sources: Record<ReviewDimension['source'], string> = {
  measured: 'Измерено', estimated: 'Оценка', assumed: 'Допущение', user: 'Задано вами',
};

const status: Record<DimensionReview['state'], string> = {
  pending: 'На согласовании', declined: 'На уточнении', confirmed: 'Согласовано', superseded: 'Предыдущие размеры',
};

const requestedDimensions: Record<DimensionPrompt['missing'][number], string> = {
  width: 'Ширина', height: 'Высота', depth: 'Глубина', elevation: 'Высота установки от пола', handleLength: 'Длина ручек',
};

export function DimensionChoiceCard({ prompt, message, draftId, disabled, estimating, onEnter, onEstimate, onAttach }: {
  prompt: DimensionPrompt;
  message?: string;
  disabled: boolean;
  estimating: boolean;
  draftId: string;
  onEnter: (text: string) => void;
  onEstimate?: () => void;
  onAttach?: () => void;
}) {
  const title = useId();
  const missing = [...new Set(prompt.missing.map(key => requestedDimensions[key]).filter(Boolean))];
  return <section className="dimension-review dimension-choice" aria-labelledby={title}>
    <header className="dimension-review-header">
      <h3 id={title}><Ruler size={16} aria-hidden="true" />Уточните размеры</h3>
    </header>
    {message ? <p>{message}</p> : missing.length > 0 && <p>{missing.join(' · ')}</p>}
    {!onEstimate && prompt.missing.length === 1 && prompt.missing[0] === 'depth' && <p>Измерьте расстояние от лицевой плоскости фасада до задней стенки.</p>}
    <div className="dimension-review-actions">
      {missing.length > 0 && <ClarificationDialog draftId={draftId} startOpen={false} disabled={disabled}
        questions={missing.map(question => ({ question, unit: 'mm' }))}
        onAnswer={answers => onEnter(answers.map(({ question, answer }) => question + ' ' + answer).join('\n'))} />}
      {onEstimate && <button type="button" className="button small secondary" disabled={disabled} onClick={onEstimate}>
        {estimating ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Camera size={15} aria-hidden="true" />}
        Оценить по фото
      </button>}
      {!onEstimate && onAttach && <button type="button" className="button small secondary" disabled={disabled} onClick={onAttach}>
        <Camera size={15} aria-hidden="true" />Добавить фото
      </button>}
    </div>
  </section>;
}

export function DimensionReviewCard({ review, disabled, action, onConfirm, onDecline }: {
  review: DimensionReview;
  disabled: boolean;
  action?: ReviewSubmission['reviewAction'];
  onConfirm?: () => void;
  onDecline?: () => void;
}) {
  const title = useId();
  return <section className="dimension-review" aria-labelledby={title} data-state={review.state}>
    <header className="dimension-review-header">
      <h3 id={title}><Ruler size={16} aria-hidden="true" />Согласование размеров</h3>
      <span className="dimension-review-state">{review.state === 'confirmed' && <Check size={12} aria-hidden="true" />}{status[review.state]}</span>
    </header>
    {review.groups.map(group => <section key={group.id} className="dimension-review-group" aria-label={group.label}>
      <h4>{group.label}</h4>
      <dl>
        {group.dimensions.map(dimension => {
          const approximate = dimension.source === 'estimated' || dimension.source === 'assumed';
          return <div className="dimension-review-row" key={dimension.id}>
            <dt>{dimension.label}</dt>
            <dd className="dimension-review-value">{approximate ? '≈ ' : ''}{quantity(dimension.valueMm)} мм</dd>
            <dd className="dimension-review-basis"><strong>{sources[dimension.source]}</strong>{dimension.basis && <span>{dimension.basis}</span>}</dd>
          </div>;
        })}
      </dl>
    </section>)}
    {(onConfirm || onDecline) && <div className="dimension-review-actions">
      {onConfirm && <button type="button" className="button small primary" disabled={disabled} onClick={onConfirm}>
        {action === 'confirm' ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Check size={15} aria-hidden="true" />}
        Да, построить
      </button>}
      {onDecline && <button type="button" className="button small secondary" disabled={disabled} onClick={onDecline}>
        {action === 'decline' && <LoaderCircle size={15} className="spin" aria-hidden="true" />}Нет, уточнить
      </button>}
    </div>}
  </section>;
}
