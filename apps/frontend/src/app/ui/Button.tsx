import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';
import './Button.css';

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Основная — одно главное действие на экране; остальные — вторичные, призрачные или опасные. */
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'md' | 'sm';
  icon?: ReactNode;
};

export function Button({
  variant = 'secondary', size = 'md', icon, className, children, type = 'button', ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={'ui-btn ui-btn_' + variant + (size === 'sm' ? ' ui-btn_sm' : '') + (className ? ' ' + className : '')}
    >
      {icon && <span className="ui-btn__icon" aria-hidden="true">{icon}</span>}
      {children && <span className="ui-btn__label">{children}</span>}
    </button>
  );
}

/** Та же кнопка, ведущая по ссылке: скачивание, переход. */
export function ButtonLink({
  variant = 'secondary', size = 'md', icon, className, children, ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & Pick<ButtonProps, 'variant' | 'size' | 'icon'>) {
  return (
    <a
      {...rest}
      className={'ui-btn ui-btn_' + variant + (size === 'sm' ? ' ui-btn_sm' : '') + (className ? ' ' + className : '')}
    >
      {icon && <span className="ui-btn__icon" aria-hidden="true">{icon}</span>}
      {children && <span className="ui-btn__label">{children}</span>}
    </a>
  );
}

export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: ReactNode;
  /** Подпись для средств доступности и всплывающая подсказка — одна и та же. */
  label: string;
  pressed?: boolean;
  expanded?: boolean;
  ariaControls?: string;
};

export function IconButton({
  icon, label, pressed, expanded, ariaControls, className, type = 'button', ...rest
}: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={'ui-iconbtn' + (className ? ' ' + className : '')}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={ariaControls}
    >
      <span className="ui-iconbtn__icon" aria-hidden="true">{icon}</span>
    </button>
  );
}
