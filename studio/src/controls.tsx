import { useEffect, type ComponentType } from 'react';
import { Check, X } from 'lucide-react';
import { finishes, partNames, type Finish } from './types';
import type { Revision } from './session';

export const finishNames: Record<Finish, string> = {
  oak: 'Дуб',
  walnut: 'Орех',
  sage: 'Шалфей',
  ivory: 'Молочный',
};
export const drawers = Object.keys(partNames).filter((id) => id.startsWith('drawer-'));

type ToolProps = {
  icon: ComponentType<{ size?: number }>;
  label: string;
  onClick: () => void;
  active?: boolean;
  text?: boolean;
  disabled?: boolean;
};
export function Tool({ icon: Icon, label, onClick, active, text, disabled }: ToolProps) {
  return (
    <button
      className={text ? 'tool-text' : 'icon'}
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon size={17} />
      {text ? label : null}
    </button>
  );
}

export function useDismiss(close: () => void) {
  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (e.key === 'Escape') close();
    }
    function outside(e: PointerEvent) {
      if (e.target instanceof Element && !e.target.closest('[data-menu]')) close();
    }
    document.addEventListener('keydown', keyboard);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', keyboard);
      document.removeEventListener('pointerdown', outside);
    };
  }, [close]);
}

export function Parts({
  selected,
  onSelect,
}: {
  selected: string[];
  onSelect: (id: string | null, add: boolean) => void;
}) {
  return (
    <div className="popover list part-list" role="group" aria-label="Детали комода">
      <div className="pop-title">
        Детали{' '}
        <button disabled={!selected.length} onClick={() => onSelect(null, false)}>
          Снять выбор
        </button>
      </div>
      {Object.entries(partNames).map(([id, title]) => (
        <button key={id} aria-pressed={selected.includes(id)} onClick={() => onSelect(id, true)}>
          <span>{title}</span>
          {selected.includes(id) && <Check size={16} />}
        </button>
      ))}
    </div>
  );
}

export function Finishes({
  selected,
  revision,
  onPick,
  onClear,
}: {
  selected: string[];
  revision: Revision;
  onPick: (value: Finish) => void;
  onClear: () => void;
}) {
  const affected = selected.filter((key) => key !== 'legs');
  const current = (v: Finish) =>
    affected.length
      ? affected.every((key) => (revision.accents[key] ?? revision.finish) === v)
      : revision.finish === v && !Object.keys(revision.accents).length;
  return (
    <section className="palette">
      <div className="palette-title">
        {selected.length ? (
          <>
            <span>
              {selected.length === 1 ? partNames[selected[0]] : 'Выбрано деталей: ' + selected.length}
            </span>
            <button aria-label="Снять выделение" title="Снять выделение" onClick={onClear}>
              <X size={15} />
            </button>
          </>
        ) : (
          <span>Отделка комода</span>
        )}
      </div>
      {selected.includes('legs') && <p className="small">Опоры из чёрного металла сохранят свою отделку.</p>}
      {(!selected.length || affected.length > 0) && (
        <div className="swatches">
          {finishes.map((value) => (
            <button key={value} aria-pressed={current(value)} onClick={() => onPick(value)}>
              <span className={'swatch ' + value}>
                {current(value) && (
                  <i>
                    <Check size={12} />
                  </i>
                )}
              </span>
              {finishNames[value]}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
