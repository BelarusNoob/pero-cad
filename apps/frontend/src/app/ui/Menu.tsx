import type { ReactNode } from 'react';
import { Kbd } from './Kbd.js';
import './Menu.css';

export function Menu({
  label, className, children, id,
}: { label: string; className?: string; children: ReactNode; id?: string }) {
  return <div id={id} role="menu" aria-label={label} className={'ui-menu' + (className ? ' ' + className : '')}>{children}</div>;
}

export type MenuItemProps = {
  icon?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  /** Цифровая подсказка выбора варианта. */
  kbd?: string;
  onClick?: () => void;
  children: ReactNode;
};

export function MenuItem({ icon, selected, disabled, kbd, onClick, children }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected ? true : false}
      aria-disabled={disabled || undefined}
      className={'ui-menu__item' + (selected ? ' ui-menu__item_selected' : '')}
      onClick={disabled ? undefined : onClick}
    >
      {icon && <span className="ui-menu__icon" aria-hidden="true">{icon}</span>}
      <span className="ui-menu__label">{children}</span>
      {kbd && <Kbd>{kbd}</Kbd>}
    </button>
  );
}
