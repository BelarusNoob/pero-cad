import { useState, type ReactNode, type RefObject } from 'react';
import { Box, SquarePen, UsersRound, X } from 'lucide-react';
import { Button, IconButton, ListRow, SearchField } from '../app/ui';
import { itemsEndpoint } from '../app/data/client';
import type { ItemSummary } from './types';


/** Изделия, в названии которых есть текст поиска; пустой поиск показывает все. */
export function visibleItems(items: ItemSummary[], filter: string): ItemSummary[] {
  const needle = filter.trim().toLowerCase();
  return needle ? items.filter((i) => i.title.toLowerCase().includes(needle)) : items;
}

const day = new Intl.DateTimeFormat('ru-RU');

/** Миниатюра выбранной версии; пока её нет или она не прочиталась — значок изделия. */
function Preview({ item }: { item: ItemSummary }) {
  const [unavailable, setUnavailable] = useState(false);
  return item.revisionId && !unavailable
    ? <img loading="lazy" alt="" src={itemsEndpoint + '/' + item.id + '/revisions/' + item.revisionId + '/thumbnail'}
        onError={() => setUnavailable(true)} />
    : <Box size={18} />;
}

type Props = {
  dialogRef: RefObject<HTMLDialogElement | null>;
  items: ItemSummary[];
  filter: string;
  onFilter: (value: string) => void;
  currentId?: string;
  onChoose: (id: string) => void;
  onClose: () => void;
  /** Создание доступно не из всякого раздела. */
  onCreate?: () => void;
  /** Доступ коллег — только в команде; кнопка показывается у владельца и администратора. */
  onShare?: (item: ItemSummary) => void;
};

/** Список изделий в окне: поиск, строки с миниатюрой и датой, действие справа. */
export function ItemsList({ dialogRef, items, filter, onFilter, currentId, onChoose, onClose, onCreate, onShare }: Props) {
  const shown = visibleItems(items, filter);
  const preview = (item: ItemSummary): ReactNode => <Preview key={item.revisionId} item={item} />;
  return (
    <dialog className="live-list" ref={dialogRef} aria-labelledby="live-list-heading"
      onClick={(e) => { if (e.target === dialogRef.current) onClose(); }}>
      <div>
        <header>
          <h2 id="live-list-heading">Изделия</h2>
          <IconButton icon={<X size={18} />} label="Закрыть список" onClick={onClose} />
        </header>
        <SearchField value={filter} onChange={onFilter} label="Поиск по изделиям" placeholder="Поиск по изделиям" autoFocus />
        {onCreate && (
          <Button variant="ghost" className="live-create" icon={<SquarePen size={16} />} onClick={() => onCreate()}>Новое изделие</Button>
        )}
        <section>
          {shown.map((i) => (
            <ListRow
              key={i.id}
              className="live-item"
              selected={i.id === currentId}
              onClick={() => onChoose(i.id)}
              icon={preview(i)}
              title={<span title={i.title}>{i.title}</span>}
              caption={<>
                {day.format(new Date(i.updatedAt))}
                {i.access === 'viewer' && <span>Только просмотр</span>}
                {i.access === 'editor' && <span>Можно изменять</span>}
              </>}
              trailing={onShare && (i.access === 'owner' || i.access === 'admin') && (
                <Button variant="ghost" size="sm" icon={<UsersRound size={16} />}
                  aria-label={'Доступ к изделию «' + i.title + '»'} onClick={() => onShare(i)}>Доступ</Button>
              )}
            />
          ))}
          {!shown.length && <p>{items.length ? 'Ничего не найдено' : 'Здесь появятся созданные изделия.'}</p>}
        </section>
      </div>
    </dialog>
  );
}
