import type { ReactNode } from 'react';
import './List.css';

export type ListRowProps = {
  icon?: ReactNode;
  title: ReactNode;
  caption?: ReactNode;
  /** Действие справа; не вкладывается в основную кнопку строки. */
  trailing?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  className?: string;
};

/** Строка списка: значок слева, заголовок с подписью, действие справа; вся строка — одна кнопка. */
export function ListRow({ icon, title, caption, trailing, selected, onClick, className }: ListRowProps) {
  return (
    <div className={'ui-row' + (selected ? ' ui-row_selected' : '') + (className ? ' ' + className : '')}>
      <button type="button" className="ui-row__main" onClick={onClick} aria-current={selected ? 'true' : undefined}>
        {icon && <span className="ui-row__icon" aria-hidden="true">{icon}</span>}
        <span className="ui-row__text">
          <span className="ui-row__title">{title}</span>
          {caption && <span className="ui-row__caption">{caption}</span>}
        </span>
      </button>
      {trailing && <span className="ui-row__trailing">{trailing}</span>}
    </div>
  );
}
