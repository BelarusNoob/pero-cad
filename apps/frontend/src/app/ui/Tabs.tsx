import './Tabs.css';

export type Tab = { id: string; label: string };

/** Сегментированные вкладки: «Чат» / «Модель» на телефоне. */
export function Tabs({
  id, label, value, onChange, tabs, className,
}: { id: string; label: string; value: string; onChange: (id: string) => void; tabs: readonly Tab[]; className?: string }) {
  return (
    <div role="tablist" aria-label={label} className={'ui-tabs' + (className ? ' ' + className : '')}>
      {tabs.map(tab => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={id + '-' + tab.id + '-tab'}
          aria-selected={value === tab.id}
          aria-controls={id + '-' + tab.id}
          className={'ui-tabs__tab' + (value === tab.id ? ' ui-tabs__tab_on' : '')}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
