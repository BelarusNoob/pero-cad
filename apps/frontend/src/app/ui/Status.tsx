import type { ReactNode } from 'react';
import { CircleAlert, CircleCheck, Clock3, Info } from 'lucide-react';
import { Mark } from './Mark';
import './Status.css';

export type Tone = 'waiting' | 'progress' | 'good' | 'bad' | 'neutral';

const icons: Record<Tone, ReactNode> = {
  waiting: <Clock3 size={16} />,
  progress: <Mark size={18} mode="analyze" />,
  good: <CircleCheck size={16} />,
  bad: <CircleAlert size={16} />,
  neutral: <Info size={16} />,
};

/** Состояние передаётся текстом и значком: читается без цвета и без анимации. */
export function Status({ tone = 'neutral', className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
  return (
    <span role="status" className={'ui-status ui-status_' + tone + (className ? ' ' + className : '')}>
      <span className="ui-status__icon" aria-hidden="true">{icons[tone]}</span>
      {children}
    </span>
  );
}

/** Понятное состояние недоступности: что недоступно, по какой причине и что можно сделать. */
export function Notice({
  title, reason, action, children, className,
}: { title: ReactNode; reason?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div role="note" className={'ui-notice' + (className ? ' ' + className : '')}>
      <span className="ui-notice__icon" aria-hidden="true"><Info size={18} /></span>
      <div className="ui-notice__body">
        <strong className="ui-notice__title">{title}</strong>
        {reason && <p className="ui-notice__reason">{reason}</p>}
        {children}
        {action && <div className="ui-notice__action">{action}</div>}
      </div>
    </div>
  );
}
