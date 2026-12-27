import { Ruler } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import type { PhotoModel, PhotoRequirements } from './approval3d-api';
import { Dialog } from './Dialog';

const fields = [
  ['width', 'Ширина'], ['depth', 'Глубина с ручками'], ['height', 'Высота'],
  ['drawers', 'Число ящиков'], ['doors', 'Число створок'],
] as const;
const directions = { front: 'К зрителю', left: 'Влево', right: 'Вправо' };
const dimension = (key: string) => key !== 'drawers' && key !== 'doors';
const format = (n: number) => String(n).replace('.', ',');
const describe = (key: string, value?: number) => value == null ? 'Не задано' : format(value) + (dimension(key) ? ' мм' : '');

export function changedParameters(value: PhotoRequirements, saved?: PhotoRequirements) {
  const changes = fields.flatMap(([key, label]) => value[key] != null && value[key] !== saved?.[key]
    ? [`${label} ${describe(key, value[key])}`] : []);
  if (value.drawerDirection && value.drawerDirection !== saved?.drawerDirection) {
    changes.push('Выдвижение ' + directions[value.drawerDirection].toLowerCase());
  }
  return changes.join('. ');
}

type Props = {
  revision?: PhotoModel['revision'];
  value: PhotoRequirements;
  onApply: (value: PhotoRequirements) => void;
  disabled: boolean;
};

function Comparison({ revision }: { revision: PhotoModel['revision'] }) {
  const { actual, requirements, changes } = revision;
  const direction = actual?.drawerDirection;
  return <>
    <h3>Редакция {revision.number}</h3>
    {actual ? <table>
      <thead><tr><th>Параметр</th><th>Задано</th><th>По модели</th></tr></thead>
      <tbody>
        {fields.map(([key, label]) => <tr key={key}>
          <th scope="row">{label}</th>
          <td>{describe(key, requirements?.[key])}</td>
          <td>{describe(key, actual[key])}</td>
        </tr>)}
        <tr>
          <th scope="row">Выдвижение</th>
          <td>{requirements?.drawerDirection ? directions[requirements.drawerDirection] : 'Не задано'}</td>
          <td>{direction === 'mixed' ? 'Разные' : direction ? directions[direction] : actual.drawers ? 'Неизвестно' : 'Нет ящиков'}</td>
        </tr>
      </tbody>
    </table> : <p>Для этой редакции нет расчёта параметров.</p>}
    {changes && <section>
      <h3>Что изменилось в этой редакции</h3>
      <dl>
        <div><dt>Добавлено деталей</dt><dd>{changes.added}</dd></div>
        <div><dt>Удалено деталей</dt><dd>{changes.removed}</dd></div>
        <div><dt>Деталей с новой геометрией</dt><dd>{changes.geometry}</dd></div>
        <div><dt>Деталей с новой отделкой</dt><dd>{changes.finish}</dd></div>
        <div><dt>Изменений в открывании</dt><dd>{changes.motions}</dd></div>
      </dl>
    </section>}
    <p>Уточните параметры, которые не заданы. Перед изготовлением отдельно проверьте конструкцию и фурнитуру.</p>
  </>;
}

function Editor({ value, revision, onApply, onClose }: Omit<Props, 'disabled'> & { onClose: () => void }) {
  const [error, setError] = useState<{ key: string; message: string }>();
  const [noDrawers, setNoDrawers] = useState(value.drawers === 0);
  const saved = revision?.requirements;
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const next: PhotoRequirements = {};
    function invalid(key: string, message: string) {
      setError({ key, message });
      form.querySelector<HTMLElement>(`[name="${key}"]`)?.focus();
    }
    for (const [key, label] of fields) {
      const raw = String(data.get(key) ?? '').trim();
      if (!raw) {
        if (saved?.[key] != null) return invalid(key, `Укажите новое значение или верните прежнее (${format(saved[key])}).`);
        continue;
      }
      const n = Number(raw.replace(',', '.'));
      if (dimension(key)) {
        if (!/^\d+([.,]\d+)?$/.test(raw) || !Number.isFinite(n) || n <= 0)
          return invalid(key, `${label} должна быть больше нуля. Введите размер в миллиметрах.`);
      } else if (!/^\d+$/.test(raw) || n > 32) {
        return invalid(key, 'Введите целое число от 0 до 32.');
      }
      next[key] = n;
    }
    const direction = data.get('drawerDirection');
    if (direction === 'front' || direction === 'left' || direction === 'right') next.drawerDirection = direction;
    onApply(next);
    onClose();
  }
  return <form className="photo-parameters" onSubmit={apply} onChange={() => setError(undefined)}>
    <p>{saved && Object.keys(saved).length
      ? 'Прежние значения можно изменить. Оставьте их, если правка их не касается.'
      : 'Заполните только известные параметры. Если ящиков или створок нет, укажите 0.'}</p>
    {fields.map(([key, label]) => <label key={key}>
      {label}{dimension(key) && ', мм'}
      <input name={key} inputMode={dimension(key) ? 'decimal' : 'numeric'} autoFocus={key === 'width'}
        defaultValue={value[key] == null ? '' : format(value[key])}
        onChange={key === 'drawers' ? event => setNoDrawers(/^0+$/.test(event.target.value.trim())) : undefined}
        aria-invalid={error?.key === key} aria-describedby={error?.key === key ? 'parameter-error' : undefined} />
      {error?.key === key && <span id="parameter-error" role="alert">{error.message}</span>}
    </label>)}
    <label>Выдвижение ящиков
      <select name="drawerDirection" disabled={noDrawers} defaultValue={value.drawerDirection ?? saved?.drawerDirection ?? ''}>
        {!saved?.drawerDirection && <option value="">Не задано</option>}
        {Object.entries(directions).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select>
    </label>
    <p>{noDrawers ? 'При нуле ящиков направление не сохраняется.'
      : 'Для обычной тумбы выберите «К зрителю». Для боковой тумбы стола укажите направление вдоль стола с места сидящего.'}</p>
    <div className="photo-parameters-actions">
      <button type="button" className="button secondary" onClick={onClose}>Отмена</button>
      <button type="submit" className="button primary">Применить</button>
    </div>
  </form>;
}

export function Approval3dParameters(props: Props) {
  const [view, setView] = useState<'compare' | 'edit'>();
  const close = () => setView(undefined);
  const count = Object.keys(props.value).length;
  return <>
    <button className="button secondary" type="button" aria-haspopup="dialog" disabled={props.disabled}
      onClick={() => setView(props.revision ? 'compare' : 'edit')}>
      <Ruler size={16} />Параметры{count > 0 && <span>{count}</span>}
    </button>
    {view && <Dialog title="Параметры изделия" onClose={close}>
      {view === 'compare' && props.revision ? <div className="photo-parameters">
        <Comparison revision={props.revision} />
        <button type="button" className="button primary" onClick={() => setView('edit')}>Изменить параметры</button>
      </div> : <Editor {...props} onClose={close} />}
    </Dialog>}
  </>;
}
