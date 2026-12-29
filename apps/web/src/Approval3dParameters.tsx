import { Ruler } from 'lucide-react';
import { Fragment, useState } from 'react';
import type { FormEvent } from 'react';
import type { PhotoModel, PhotoRequirements } from './approval3d-api';
import { changedSupport, sideNames, supportChoices, supportLabel, supportText, supportWarning } from './approval3d-support';
import { Dialog } from './Dialog';
import { AxisFields, AxisReport } from './Approval3dSections';
import { DrawerBoxFields, DrawerBoxReport } from './Approval3dDrawerBox';
import { boxSummary, changedBox, readDrawerBox } from './approval3d-drawer-box';
import { axisExact, axisModelText, axisOf, axisRounded, axisTitle, changedAxes, readAxes } from './approval3d-sections';

const fields = [
  ['width', 'Ширина'], ['depth', 'Глубина с ручками'], ['height', 'Высота'],
  ['carcassThicknessMm', 'Толщина корпуса'],
  ['drawers', 'Число ящиков'], ['doors', 'Число створок'],
] as const;
const layoutFields = [
  ['drawerRows', 'Ящики по рядам'], ['doorRows', 'Створки по рядам'],
  ['handles', 'Ручки'], ['openCells', 'Открытые ячейки'], ['openColumns', 'Ячейки по столбцам'],
] as const;
const groups = {
  drawerRows: { count: 'drawers', order: 'сверху вниз', by: 'по рядам' },
  doorRows: { count: 'doors', order: 'сверху вниз', by: 'по рядам' },
  openColumns: { count: 'openCells', order: 'слева направо', by: 'по столбцам' },
} as const;
const isSeries = (key: string): key is keyof typeof groups => Object.hasOwn(groups, key);
const showLayout = (value?: number[] | number) => Array.isArray(value) ? value.join(', ') || '0' : value?.toString();
const total = (rows: number[]) => rows.reduce((sum, n) => sum + n, 0);

function parseSeries(key: keyof typeof groups, raw: string) {
  if (raw === '0') return [];
  if (!/^\d+(?:(?:\s*,\s*|\s+)\d+)*$/.test(raw)) return;
  const counts = raw.split(/[\s,]+/).map(Number);
  if (counts.length > 100 || counts.some(n => n <= 0)) return;
  if (total(counts) <= (key === 'openColumns' ? 1000 : 32)) return counts;
}

const directions = { front: 'К зрителю', left: 'Влево', right: 'Вправо' };
const dimension = (key: string) => key !== 'drawers' && key !== 'doors';
const format = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumSignificantDigits: 21 }).format;
const describe = (key: string, value?: number) => value == null ? 'Не задано' : format(value) + (dimension(key) ? ' мм' : '');

const validThickness = (n: number) => Number.isFinite(n) && n > 0 && n <= 1_000_000;

export function parseCarcassThickness(input: string, previous?: number) {
  const raw = input.trim();
  if (!raw) return previous == null ? undefined : `Укажите толщину или верните прежнее значение (${format(previous)} мм).`;
  const match = /^(\d*)(?:[.,](\d+))?$/.exec(raw);
  const n = Number(raw.replace(',', '.'));
  if (!match || !validThickness(n)) return 'Введите толщину в миллиметрах больше нуля и не более 1 000 000.';
  // При преобразовании в число значащие цифры не должны исчезать.
  const whole = match[1].replace(/^0+/, '') || '0';
  const fraction = match[2]?.replace(/0+$/, '');
  if (format(n) !== (fraction ? `${whole},${fraction}` : whole)) return 'Не удаётся сохранить эту толщину без округления. Уточните замер.';
  return n;
}

export function changedParameters(value: PhotoRequirements, saved?: PhotoRequirements,
  model?: PhotoModel['revision']['sectionAxes']) {
  const changes = fields.flatMap(([key, label]) => value[key] != null && value[key] !== saved?.[key]
    ? [`${label} ${describe(key, value[key])}`] : []);
  const support = value.deskSupport;
  if (support && changedSupport(support, saved?.deskSupport)) {
    changes.push(supportText(support));
  }
  if (value.drawerDirection && value.drawerDirection !== saved?.drawerDirection) {
    changes.push('Выдвижение ' + directions[value.drawerDirection].toLowerCase());
  }
  if (value.drawerBox && changedBox(value.drawerBox, saved?.drawerBox)) {
    changes.push('Для всех ящиков заданы ' + boxSummary(value.drawerBox));
  }
  for (const [key, label] of layoutFields) {
    const text = showLayout(value[key]);
    if (text && text !== showLayout(saved?.[key])) {
      changes.push(label + (isSeries(key) ? ' ' + groups[key].order : '') + ' ' + text);
    }
  }
  for (const axis of changedAxes(value.sectionAxes, saved?.sectionAxes)) {
    const measured = axisOf(model, axis);
    const positions = axis.xMm.map((x, i) => {
      if (measured?.xMm[i] !== x) return axisExact(x);
      return (axisRounded(x) !== axisModelText(x) ? '≈' : '') + axisRounded(x);
    });
    changes.push(`${axisTitle(axis)}, оси слева в мм ${positions.join(' ')}`);
  }
  return changes.join('. ');
}

type Props = {
  revision?: PhotoModel['revision'];
  value: PhotoRequirements;
  onApply: (value: PhotoRequirements) => void;
  disabled: boolean;
};

export function roundDraft(revision: PhotoModel['revision'], text: string, value = revision.requirements) {
  const { actual, layout, scene } = revision;
  if (!actual || actual.drawerDirection !== 'front' || !actual.drawers || actual.drawers > 4 || actual.doors
    || layout?.diameter != null || layout?.openCells || layout?.drawerRows?.some(n => n !== 1)
    || revision.deskSupport || scene.controlDimensions?.length || value?.deskSupport || value?.sectionAxes?.length
    || value?.carcassThicknessMm || value?.drawerBox) return;
  const instruction = 'Сделай тумбу круглой, если смотреть сверху.';
  if (text.includes(instruction)) return;
  const draft = text ? text + '\n' + instruction : instruction;
  if (draft.length <= 8000) return draft;
}

export function Comparison({ revision, onRound }: { revision: PhotoModel['revision']; onRound?: () => void }) {
  const { actual, requirements, changes, layout, carcass, deskSupport } = revision;
  const warning = supportWarning(revision);
  const thickness = carcass && Number.isInteger(carcass.panelCount) && carcass.panelCount > 0 && validThickness(carcass.thicknessMm)
    ? describe('carcassThicknessMm', carcass.thicknessMm) : 'Не определено';
  const direction = actual?.drawerDirection;
  const visibleLayout = layoutFields.filter(([key]) => key === 'openColumns'
    ? layout?.openColumns != null || requirements?.openColumns != null : layout != null);
  function requested(key: typeof fields[number][0] | typeof layoutFields[number][0]) {
    if (key === 'openCells' && requirements?.openColumns && requirements.openCells == null) {
      return <>{total(requirements.openColumns)}<small>по столбцам</small></>;
    }
    if (isSeries(key) || key === 'handles' || key === 'openCells') return showLayout(requirements?.[key]) ?? 'Не задано';
    const rows = key === 'drawers' ? requirements?.drawerRows : key === 'doors' ? requirements?.doorRows : undefined;
    if (rows && requirements?.[key] == null) return <>{total(rows)}<small>по рядам</small></>;
    return describe(key, requirements?.[key]);
  }
  return <>
    <h3>Редакция {revision.number}</h3>
    {layout?.diameter != null && <p><strong>Круглый корпус</strong>. Диаметр {describe('width', layout.diameter)} без ручек.</p>}
    {onRound && <button type="button" className="button secondary" onClick={onRound}>Добавить в чат «Круглый корпус»</button>}
    {warning && <strong className="photo-support-warning">{warning}</strong>}
    {actual || carcass || requirements?.carcassThicknessMm != null || deskSupport ? <table>
      <thead><tr><th>Параметр</th><th>Задано</th><th>По модели</th></tr></thead>
      <tbody>
        {deskSupport && <tr>
          <th scope="row">Опора столешницы<small>С места сидящего</small></th>
          <td>{requirements?.deskSupport ? supportText(requirements.deskSupport) : 'Не задано'}</td>
          <td>{deskSupport.kind === 'wall' ? 'Крепление не показано'
            : deskSupport.kind ? supportText({ kind: deskSupport.kind, side: deskSupport.side }) : 'Не определено'}</td>
        </tr>}
        {fields.map(([key, label]) => (actual || key === 'carcassThicknessMm')
          && !(layout?.diameter && key === 'carcassThicknessMm' && !requirements?.carcassThicknessMm) && <tr key={key}>
          <th scope="row">{label}</th>
          <td>{requested(key)}</td>
          <td>{key === 'carcassThicknessMm' ? thickness : describe(key, actual?.[key])}</td>
        </tr>)}
        {actual && <tr>
          <th scope="row">Выдвижение</th>
          <td>{requirements?.drawerDirection ? directions[requirements.drawerDirection] : 'Не задано'}</td>
          <td>{direction === 'mixed' ? 'Разные' : direction ? directions[direction] : actual.drawers ? 'Неизвестно' : 'Нет ящиков'}</td>
        </tr>}
        {visibleLayout.map(([key, label]) => <tr key={key}>
          <th scope="row">{label}{isSeries(key) && <small>{groups[key].order}</small>}</th>
          <td>{requested(key)}</td>
          <td>{showLayout(layout?.[key]) ?? 'Неясно'}</td>
        </tr>)}
      </tbody>
    </table> : <p>Для этой редакции нет расчёта параметров.</p>}
    {visibleLayout.some(([key]) => layout?.[key] == null) &&
      <p>«Неясно» означает, что по модели нельзя однозначно определить значение. Сверьте его с фото.</p>}
    <DrawerBoxReport revision={revision} />
    <AxisReport revision={revision} />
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

type ParameterError = { key: string; message: string };

export function readParameters(data: FormData, revision?: PhotoModel['revision']):
  { value: PhotoRequirements; error?: never } | { error: ParameterError; value?: never } {
  const saved = revision?.requirements;
  const next: PhotoRequirements = {};
  const invalid = (key: string, message: string) => ({ error: { key, message } });
  const choice = data.get('deskSupport');
  if (choice) {
    const kind = supportChoices(revision?.deskSupport).find(option => option === choice);
    if (!kind || (revision && !revision.deskSupport)) return invalid('deskSupport', 'Проверьте опору этой редакции.');
    next.deskSupport = revision?.deskSupport ? { kind, side: revision.deskSupport.side } : { kind };
  } else if (saved?.deskSupport) next.deskSupport = saved.deskSupport;
  for (const [key, label] of fields) {
    const raw = String(data.get(key) ?? '').trim();
    if (key === 'carcassThicknessMm') {
      const thickness = parseCarcassThickness(raw, saved?.[key]);
      if (typeof thickness === 'string') return invalid(key, thickness);
      if (thickness != null) next[key] = thickness;
      continue;
    }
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
  for (const [key] of layoutFields) {
    const raw = String(data.get(key) ?? '').trim();
    if (!raw) {
      const previous = showLayout(saved?.[key]);
      if (previous) return invalid(key, `Укажите новое значение или верните прежнее (${previous}).`);
      continue;
    }
    if (isSeries(key)) {
      const parts = parseSeries(key, raw);
      if (!parts) return invalid(key, key === 'openColumns'
        ? 'Введите до 100 целых положительных чисел с суммой до 1000 или один 0.'
        : 'Введите целые числа от 1 до 32 с суммой до 32 или один 0.');
      const count = next[groups[key].count];
      if (count != null && total(parts) !== count) {
        return invalid(key, `Сумма ${groups[key].by} равна ${total(parts)}, а указано ${count}. Исправьте разбивку или общее число.`);
      }
      next[key] = parts;
    } else {
      if (!/^\d+$/.test(raw) || Number(raw) > 1000) return invalid(key, 'Введите целое число от 0 до 1000.');
      next[key] = Number(raw);
    }
  }
  if (revision?.sectionAxes?.length) {
    const result = readAxes(data, revision, next.width);
    if (result.error) return result;
    if (result.axes.length) next.sectionAxes = result.axes;
  }
  const direction = data.get('drawerDirection');
  if (direction === 'front' || direction === 'left' || direction === 'right') next.drawerDirection = direction;
  if (data.has('drawerBoxEnabled')) {
    const result = readDrawerBox(data, revision);
    if (result.error) return result;
    if (changedBox(result.box, saved?.drawerBox) && changedParameters(next, saved)) {
      return invalid('drawerBoxEnabled', 'Измените короба отдельно. Верните прежние значения остальных параметров или снимите флажок.');
    }
    next.drawerBox = result.box;
  }
  return { value: next };
}

function SupportField({ revision, value, error }: Pick<Props, 'revision' | 'value'> & { error?: ParameterError }) {
  const report = revision?.deskSupport;
  if (revision && !report) return null;
  const question = report && report.status !== 'confirmed'
    ? report.question || `На что опирается столешница ${sideNames[report.side]}?` : '';
  const model = report?.kind && supportText({ kind: report.kind, side: report.side }).toLowerCase();
  const field = <div className="photo-support">
    {report && <p id="support-hint">
      {model && <strong>{report.kind === 'wall' ? 'Задано' : 'В модели'} {model}. </strong>}
      {question}
      {!question.includes('с места сидящего') && ' Стороны указаны с места сидящего.'}
    </p>}
    <label>Опора столешницы
      <select name="deskSupport" autoFocus={!!report} aria-describedby={report ? 'support-hint' : undefined}
        defaultValue={value.deskSupport?.kind ?? ''}>
        {!revision?.requirements?.deskSupport && <option value="">Уточнить позже</option>}
        {supportChoices(report).map(kind => <option key={kind} value={kind}>{supportLabel(kind, report?.side)}</option>)}
      </select>
      {error?.key === 'deskSupport' && <span role="alert">{error.message}</span>}
    </label>
  </div>;
  return report ? field : <details open={!!value.deskSupport}><summary>Опора столешницы</summary>{field}</details>;
}

export function Editor({ value, revision, onApply, onClose }: Omit<Props, 'disabled'> & { onClose: () => void }) {
  const [error, setError] = useState<ParameterError>();
  const [zeroDrawers, setZeroDrawers] = useState(value.drawers === 0);
  const [axisWidth, setAxisWidth] = useState(value.width);
  const [series, setSeries] = useState({ drawerRows: value.drawerRows, doorRows: value.doorRows, openColumns: value.openColumns });
  const noDrawers = zeroDrawers || series.drawerRows?.length === 0;
  const round = revision?.layout?.diameter != null;
  const saved = revision?.requirements;
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const result = readParameters(new FormData(form), revision);
    if (result.error) {
      setError(result.error);
      const input = form.querySelector<HTMLElement>(`[name="${result.error.key}"]`);
      input?.closest('details')?.setAttribute('open', '');
      input?.focus({ preventScroll: true });
      requestAnimationFrame(() => input?.closest('label')?.scrollIntoView({ block: 'center' }));
      return;
    }
    onApply(result.value);
    onClose();
  }
  return <form className="photo-parameters" onSubmit={apply} onChange={() => setError(undefined)}>
    {revision && <SupportField revision={revision} value={value} error={error} />}
    <p>{round
      ? 'Укажите диаметр без ручек и высоту вместе с основанием. Полную глубину вводите только при наличии замера с ручками.'
      : revision?.deskSupport
      ? 'Чтобы изменить опору без ИИ, нажмите «Применить», затем «Отправить» без фото и сообщения.'
      : revision?.sectionAxes?.length
      ? 'Для пересчёта без ИИ измените разбивку, габариты или толщину корпуса. Нажмите «Применить», затем «Отправить» без фото и сообщения.'
      : revision?.canResize
      ? 'Для пересчёта без ИИ измените габариты, толщину корпуса или оба параметра. Нажмите «Применить», затем «Отправить» без фото и сообщения.'
      : saved && Object.keys(saved).length
        ? 'Прежние значения можно изменить. Оставьте их, если правка их не касается.'
        : 'Заполните только известные параметры. Если ящиков или створок нет, укажите 0.'}</p>
    {fields.map(([key, label]) => !(round && key === 'carcassThicknessMm' && !value.carcassThicknessMm) && <Fragment key={key}>
      <label>
        {round && key === 'width' ? 'Диаметр корпуса' : label}{dimension(key) && ', мм'}
        <input name={key} inputMode={dimension(key) ? 'decimal' : 'numeric'} autoFocus={!revision?.deskSupport && key === 'width'}
          defaultValue={value[key] == null ? '' : format(value[key])}
          onChange={key === 'drawers' ? event => setZeroDrawers(/^0+$/.test(event.target.value.trim()))
            : key === 'width' && revision?.sectionAxes?.length ? event => {
              const raw = event.target.value.trim();
              setAxisWidth(/^\d+([.,]\d+)?$/.test(raw) ? Number(raw.replace(',', '.')) : NaN);
            } : undefined}
          aria-invalid={error?.key === key}
          aria-describedby={error?.key === key ? 'parameter-error' : key === 'carcassThicknessMm' ? 'carcass-hint' : undefined} />
        {error?.key === key && <span id="parameter-error" role="alert">{error.message}</span>}
      </label>
      {key === 'width' && revision && <AxisFields revision={revision} value={value} error={error} width={axisWidth} />}
      {key === 'carcassThicknessMm' && <p id="carcass-hint">
        Введите свой размер, например 16 или 18 мм. Он задаёт толщину боковин, полок, перегородок,
        дна и крышки внутри корпуса во всех ярусах и тумбах. Фасады, задник, ящики, столешница и накладные плиты сохраняют свою толщину.
      </p>}
    </Fragment>)}
    <label>Выдвижение ящиков
      <select name="drawerDirection" disabled={noDrawers} defaultValue={value.drawerDirection ?? saved?.drawerDirection ?? ''}>
        {!saved?.drawerDirection && <option value="">Не задано</option>}
        {Object.entries(directions).map(([key, label]) => (!round || key === 'front') && <option value={key} key={key}>{label}</option>)}
      </select>
    </label>
    <p>{round ? 'В круглом корпусе от одного до четырёх ящиков. Они выдвигаются к зрителю.'
      : noDrawers ? 'При нуле ящиков направление не сохраняется.'
      : 'Для обычной тумбы выберите «К зрителю». Для боковой тумбы стола укажите направление вдоль стола с места сидящего.'}</p>
    {revision?.canEditDrawerBox && <DrawerBoxFields revision={revision} draft={value.drawerBox} error={error} />}
    {!revision && <SupportField value={value} error={error} />}
    <details open={layoutFields.some(([key]) => value[key] != null)}>
      <summary>Ряды, ручки и ячейки</summary>
      <p id="rows-hint">{round ? 'В каждом ряду по одному ящику. Перечислите единицы через пробел по числу рядов.'
        : <>Перечислите ряды сверху вниз через пробел или запятую. Если сверху три ящика, а снизу два, введите <strong>3&nbsp;2</strong>.</>}</p>
      <p id="columns-hint">Укажите число ячеек в каждом открытом столбце слева направо. Закрытые секции пропустите. Если ячеек нет, введите 0.</p>
      {layoutFields.map(([key, label]) => {
        const parts = isSeries(key) ? series[key] : undefined;
        const hint = key === 'openColumns' ? 'columns-hint' : isSeries(key) ? 'rows-hint' : undefined;
        return <label key={key}>
          <span>{label}{parts && <small>Всего {total(parts)}</small>}</span>
          <input name={key} aria-label={label} inputMode={isSeries(key) ? 'text' : 'numeric'}
            defaultValue={showLayout(value[key]) ?? ''}
            onChange={isSeries(key) ? event => setSeries({ ...series, [key]: parseSeries(key, event.target.value.trim()) }) : undefined}
            aria-invalid={error?.key === key}
            aria-describedby={error?.key === key ? 'parameter-error' : hint} />
          {error?.key === key && <span id="parameter-error" role="alert">{error.message}</span>}
        </label>;
      })}
    </details>
    <div className="photo-parameters-actions">
      <button type="button" className="button secondary" onClick={onClose}>Отмена</button>
      <button type="submit" className="button primary">Применить</button>
    </div>
  </form>;
}

export type ParameterView = 'compare' | 'edit' | undefined;

export function Approval3dParameters(props: Props & {
  view: ParameterView; setView: (view: ParameterView) => void; onRound?: () => void;
}) {
  const { view, setView } = props;
  const close = () => setView(undefined);
  const count = Object.keys(props.value).length;
  return <>
    <button className="button secondary" type="button" aria-haspopup="dialog" disabled={props.disabled}
      onClick={() => setView(props.revision ? 'compare' : 'edit')}>
      <Ruler size={16} />Параметры{count > 0 && <span>{count}</span>}
    </button>
    {view && <Dialog title="Параметры изделия" onClose={close} wide={!!props.revision?.sectionAxes?.length}>
      {view === 'compare' && props.revision ? <div className="photo-parameters">
        <Comparison revision={props.revision} onRound={props.disabled ? undefined : props.onRound} />
        <button type="button" className="button primary" onClick={() => setView('edit')}>Изменить параметры</button>
      </div> : <Editor key={props.revision?.id} {...props} onClose={close} />}
    </Dialog>}
  </>;
}
