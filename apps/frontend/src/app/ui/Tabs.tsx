import {focusIndex} from './keyboard';
import './Tabs.css';

export type Tab = { id: string; label: string };

/** Сегментированные вкладки: «Чат» / «Модель» на телефоне. */
export function Tabs({
  id, label, value, onChange, tabs, className,
}: { id: string; label: string; value: string; onChange: (id: string) => void; tabs: readonly Tab[]; className?: string }) {
  return (
    <div role="tablist" aria-label={label} className={'ui-tabs' + (className ? ' ' + className : '')}>
      {tabs.map((tab,index) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={id + '-' + tab.id + '-tab'}
          aria-selected={value === tab.id}
          tabIndex={value===tab.id?0:-1}
          aria-controls={id + '-' + tab.id}
          className={'ui-tabs__tab' + (value === tab.id ? ' ui-tabs__tab_on' : '')}
          onClick={() => onChange(tab.id)}
          onKeyDown={event=>{
            if(event.altKey||event.ctrlKey||event.metaKey)return;
            const next=focusIndex(event.key,index,tabs.length,'horizontal');
            if(next===undefined)return;
            event.preventDefault();
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            onChange(tabs[next].id);
          }}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
