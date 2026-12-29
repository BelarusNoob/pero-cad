import { useState } from 'react';
import type { DrawerBox } from '../../../scripts/approval3d/drawer-box.mjs';
import type { PhotoModel } from './approval3d-api';
import { boxFields, boxSummary, changedBox } from './approval3d-drawer-box';
import { axisExact as format } from './approval3d-sections';

type Props = {
  revision: PhotoModel['revision'];
  draft?: DrawerBox;
  error?: { key: string; message: string };
};

export function DrawerBoxReport({ revision }: Pick<Props, 'revision'>) {
  if (!revision.canEditDrawerBox) return null;
  const saved = revision.requirements?.drawerBox;
  return <section>
    <h3>Короба ящиков</h3>
    <p>{saved ? `Для всех ящиков заданы ${boxSummary(saved)}.`
      : 'Короба рассчитаны по модели. Общие замеры для всех ящиков пока не заданы.'}</p>
  </section>;
}

export function DrawerBoxFields({ revision, draft, error }: Props) {
  const saved = revision.requirements?.drawerBox;
  const pending = !!draft && changedBox(draft, saved);
  const initial = draft ?? saved;
  const [enabled, setEnabled] = useState(pending);
  const [bottom, setBottom] = useState<string>(initial?.bottom ?? '');
  const inset = bottom === 'insetRear';
  const alert = (name: string) => error?.key === name && <span id="drawer-error" role="alert">{error.message}</span>;
  return <details data-drawer-box="" open={pending}>
    <summary>Короба ящиков</summary>
    <input type="hidden" name="drawerBoxRevision" value={revision.id} />
    <label className="photo-box-toggle">
      <input type="checkbox" name="drawerBoxEnabled" checked={enabled}
        onChange={event => setEnabled(event.currentTarget.checked)} />
      Изменить все ящики изделия
      {alert('drawerBoxEnabled')}
    </label>
    {enabled ? <>
      <label className="photo-box-bottom">Вид дна
        <select name="drawerBoxBottom" value={bottom} onChange={event => setBottom(event.currentTarget.value)}
          aria-invalid={error?.key === 'drawerBoxBottom'}>
          <option value="" disabled>Выберите вид дна</option>
          <option value="overlay">Накладное дно</option>
          <option value="insetRear">Вкладное дно</option>
        </select>
        {alert('drawerBoxBottom')}
      </label>
      {inset ? <p>Дно между боковинами, без пазов. Задняя стенка у торца дна. Фасад заменяет переднюю стенку.
        Подъём измеряйте от низа боковины до нижней поверхности дна.</p>
        : bottom && <p>Дно под боковинами, передней и задней стенками. Фасад установлен отдельно.</p>}
      <div className="photo-box-sizes">
        {boxFields.map(([key, name, label]) => {
          if (key === 'riseMm' && !inset) return null;
          const value = initial?.[key];
          return <label key={name}>{label}, мм
            <input name={name} inputMode="decimal" defaultValue={value ? format(value) : ''}
              placeholder={key === 'heightMm' ? 'По проёму' : undefined}
              aria-invalid={error?.key === name} aria-describedby={error?.key === name ? 'drawer-error' : undefined} />
            {alert(name)}
          </label>;
        })}
      </div>
      <p>Глубину измеряйте от внутренней стороны фасада. Оставьте высоту пустой для расчёта по каждому проёму.</p>
      <p>Нажмите «Применить», затем «Отправить» без сообщения, фото и других правок.</p>
    </> : <>
      {saved && <p>В этой редакции заданы {boxSummary(saved)}.</p>}
      <p>Пример команды в чате</p>
      <p>Все ящики: стенки 15 мм, дно накладное 9 мм, зазор сбоку 11 мм, глубина короба 410 мм, ход 330 мм</p>
    </>}
    <small>Фасады и ручки сохранятся. Направляющие и присадку нужно проверить отдельно.</small>
  </details>;
}
