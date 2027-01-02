import { Children,cloneElement,isValidElement,type ReactNode } from 'react';
import { moveInList } from './keyboard';
import { Kbd } from './Kbd.js';
import './Menu.css';

export function Menu({
  label, className, children, id,
}: { label: string; className?: string; children: ReactNode; id?: string }) {
  const rows=Children.toArray(children);
  const enabled=rows.filter(row=>isValidElement<MenuItemProps>(row)&&row.type===MenuItem&&!row.props.disabled);
  const current=enabled.find(row=>isValidElement<MenuItemProps>(row)&&row.props.selected)??enabled[0];
  return <div id={id} role="menu" aria-label={label} className={'ui-menu' + (className ? ' ' + className : '')}
    onKeyDown={event=>{
      if(event.altKey||event.ctrlKey||event.metaKey)return;
      const buttons=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:enabled'));
      if(moveInList(event.key,event.target,buttons,true))event.preventDefault();
    }}>
    {rows.map(row=>isValidElement<MenuItemProps>(row)&&row.type===MenuItem?
      cloneElement(row,{tabIndex:row===current?0:-1}):row)}
  </div>;
}

export type MenuItemProps = {
  tabIndex?:number;
  icon?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  /** Цифровая подсказка выбора варианта. */
  kbd?: string;
  onClick?: () => void;
  children: ReactNode;
};

export function MenuItem({ icon, selected, disabled, kbd, onClick, children,tabIndex }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected ? true : false}
      aria-disabled={disabled || undefined}
      tabIndex={disabled?-1:tabIndex}
      disabled={disabled}
      className={'ui-menu__item' + (selected ? ' ui-menu__item_selected' : '')}
      onClick={disabled ? undefined : onClick}
    >
      {icon && <span className="ui-menu__icon" aria-hidden="true">{icon}</span>}
      <span className="ui-menu__label">{children}</span>
      {kbd && <Kbd>{kbd}</Kbd>}
    </button>
  );
}
