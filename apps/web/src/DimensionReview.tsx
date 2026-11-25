import { Check, LoaderCircle, Ruler } from 'lucide-react';
import { useId } from 'react';
import { quantity } from './format';
import type { DimensionReview, ReviewDimension, ReviewSubmission } from './types';

const sources: Record<ReviewDimension['source'], string> = {
  measured: 'Измерено', estimated: 'Оценка', assumed: 'Допущение', user: 'Задано вами',
};

const status: Record<DimensionReview['state'], string> = {
  pending: 'На согласовании', declined: 'На уточнении', confirmed: 'Согласовано', superseded: 'Предыдущие размеры',
};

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
