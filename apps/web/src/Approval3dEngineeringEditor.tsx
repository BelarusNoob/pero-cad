import { FileBox, FolderOpen, ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ReferenceFileError, referenceHash } from './approval3d-engineering-files';
import { decimal } from './Approval3dEngineeringSizes';
import type { Decision, DecisionInput, Details, Measurements } from './approval3d-engineering-api';

const fields = [
  ['panels', 'Панели и кромки', 'Толщина, кромки, наполнение'],
  ['hardware', 'Фурнитура и ход', 'Навеска, направляющие, ход'],
  ['connections', 'Крепления и соединения', 'Типы крепежа, узлы, расположение'],
  ['drilling', 'Схема присадки', 'Привязки, диаметры, глубины'],
] as const;
const directions = { front: 'К зрителю', left: 'Влево', right: 'Вправо', mixed: 'Разное' };
const mm = (value: number) => decimal(value) + ' мм';

function Measures({ value }: { value: Measurements }) {
  return <dl className="engineering-measures">
    <div><dt>Ширина</dt><dd>{mm(value.width)}</dd></div>
    <div><dt>Глубина с ручками</dt><dd>{mm(value.depth)}</dd></div>
    <div><dt>Высота</dt><dd>{mm(value.height)}</dd></div>
    <div><dt>Створки</dt><dd>{value.doors}</dd></div>
    <div><dt>Ящики</dt><dd>{value.drawers}</dd></div>
    <div><dt>Выдвижение</dt><dd>{!value.drawers ? 'Нет ящиков' :
      value.drawerDirection ? directions[value.drawerDirection] : 'Неизвестно'}</dd></div>
  </dl>;
}

export function DecisionSummary({ current }: { current: Decision }) {
  return <div className="engineering-summary">
    <strong>{current.order ? 'Заказ ' + current.order : 'Заказ не указан'}</strong>
    {current.measurements ? <Measures value={current.measurements} /> : <p>Замеры не подтверждены.</p>}
    {current.mode === 'reference' ? <>
      {current.referenceSha256 ? <div>SHA-256 эталона<code>{current.referenceSha256}</code></div> : <p>Эталон не выбран.</p>}
      {current.material && <p>Новый материал панели UID {current.material.uid} — {current.material.expected}</p>}
    </> : fields.map(([key, title]) => <div key={key}>
      <strong>{title}</strong><p>{current.details?.[key] || 'Не указано'}</p>
    </div>)}
    {current.comment && <div><strong>Комментарий</strong><p>{current.comment}</p></div>}
  </div>;
}

// Только значения формы. Файлы, отчёты и подтверждение замеров не восстанавливаем.
export type EditorDraft = {
  order: string; mode: DecisionInput['mode']; details: Details; comment: string;
  hash?: string; replace: boolean; uid: string; expected: string; failure?: string;
};

type Props = {
  actual?: Measurements; current: Decision | null; restored?: EditorDraft;
  onDraftChange?: (draft: EditorDraft) => void;
  onSave: (input: DecisionInput, draft: EditorDraft) => void; onCancel?: () => void;
};

export function DecisionEditor({ actual, current, restored, onDraftChange, onSave, onCancel }: Props) {
  const [draft, setDraft] = useState<EditorDraft>(() => restored ?? {
    order: current?.order ?? '', mode: current?.mode ?? 'reference', details: current?.details ?? {},
    comment: current?.comment ?? '', hash: current?.referenceSha256, replace: !!current?.material,
    uid: String(current?.material?.uid ?? ''), expected: current?.material?.expected ?? '',
  });
  useEffect(() => onDraftChange?.(draft), [draft, onDraftChange]);
  const { order, mode, details, comment, hash, replace, uid, expected, failure } = draft;
  const update = (patch: Partial<EditorDraft>) => setDraft(value => ({ ...value, ...patch }));
  const [accepted, setAccepted] = useState(!restored && !!current?.measurements && !current.confirmed);
  const [reading, setReading] = useState(false);
  const setFailure = (message: string) => update({ failure: message });
  const [notice, setNotice] = useState('');
  const reference = mode === 'reference';
  const blocked = reading || (reference && !!failure);
  const canAccept = actual && (!actual.drawers || actual.drawerDirection);
  const measurements = accepted && actual && canAccept ? {
    width: actual.width, height: actual.height, depth: actual.depth, doors: actual.doors,
    drawers: actual.drawers, drawerDirection: actual.drawers ? actual.drawerDirection : undefined,
  } : undefined;
  const material = reference && hash && replace ? { uid: Number(uid), expected: expected.trim() } : undefined;
  const invalidMaterial = material && (!/^[1-9]\d*$/.test(uid.trim()) || !Number.isSafeInteger(material.uid) || !material.expected);
  const missing = [];
  if (!order.trim()) missing.push('укажите заказ');
  if (!measurements) missing.push('сверьте размеры и открывание');
  if (reference) {
    if (!hash) missing.push('выберите файл эталона');
    if (invalidMaterial) missing.push('укажите целый положительный UID и материал или снимите отметку о замене');
  } else {
    const empty = fields.filter(([key]) => !details[key]?.trim()).map(([, title]) => title.toLowerCase());
    if (empty.length) missing.push('опишите ' + empty.join(', '));
  }

  async function choose(file: File) {
    setReading(true);
    setNotice('');
    try {
      const next = await referenceHash(file);
      setFailure('');
      if (next !== hash) {
        if (hash) setNotice(replace ? 'Эталон изменился. Укажите замену материала заново.' : 'Эталон изменился.');
        update({ hash: next, replace: false, uid: '', expected: '' });
      }
    } catch (reason) {
      setFailure(reason instanceof ReferenceFileError ? reason.message :
        'Не удалось прочитать файл. Выберите его заново.');
    } finally {
      setReading(false);
    }
  }

  function submit(confirmed: boolean) {
    if (blocked || invalidMaterial || (confirmed && missing.length)) return;
    const source = reference ? { referenceSha256: hash, material } : {
      details: Object.fromEntries(fields.map(([key]) => [key, details[key]?.trim() || undefined])),
    };
    onSave({ order: order.trim(), mode, confirmed, measurements, ...source, comment: comment.trim() || undefined }, draft);
  }

  return <>
    <label className="engineering-order">Заказ
      <input type="text" autoComplete="off" maxLength={100} value={order} placeholder="Номер или обозначение"
        onChange={event => update({ order: event.target.value })} />
    </label>
    <section className="engineering-section">
      <h3>Размеры закрытой модели</h3>
      {actual && <Measures value={actual} />}
      {reference && <p>Перед подтверждением эталона сверьте закрытую модель в БАЗИСе с этой редакцией.
        Проверьте ширину по X, глубину с выступами и ручками по Z и высоту по Y.</p>}
      {canAccept ? <label className="engineering-check">
        <input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
        Подтверждаю размеры и открывание
      </label> : <p>Нет полного расчёта параметров. Доступен только черновик.</p>}
    </section>
    <section className="engineering-section">
      <div role="radiogroup" aria-label="Основание решения" className="engineering-mode">
        <label><input type="radio" name="basis" checked={reference} disabled={reading} onChange={() => update({ mode: 'reference' })} />
          <FileBox size={17} />Эталон</label>
        <label><input type="radio" name="basis" checked={!reference} disabled={reading} onChange={() => update({ mode: 'parameters' })} />
          <ListChecks size={17} />Параметры изделия</label>
      </div>
      {reference ? <>
        <div className="engineering-pick">
          <label className="button secondary engineering-file"><FolderOpen size={16} />Выбрать эталон .b3d
            <input type="file" accept=".b3d" disabled={reading} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void choose(file);
            }} />
          </label>
          <p>До 250 МиБ. Файл остаётся на устройстве. Сервер получает только хеш эталона.</p>
        </div>
        {reading && <p role="status">Вычисляем SHA-256…</p>}
        {failure && !reading && <>
          <p role="alert">{failure}</p>
          <button type="button" className="button secondary" onClick={() => setFailure('')}>
            {hash ? 'Вернуть прежний эталон' : 'Отменить выбор файла'}
          </button>
        </>}
        {notice && <p role="status">{notice}</p>}
        {hash && !blocked && <>
          <div>SHA-256 эталона<code>{hash}</code></div>
          <label className="engineering-check">
            <input type="checkbox" checked={replace} onChange={event => update({ replace: event.target.checked })} />
            Заменить материал панели
          </label>
          {replace && <div className="engineering-fields">
            <label>UID панели
              <input type="text" inputMode="numeric" value={uid} onChange={event => update({ uid: event.target.value })} />
            </label>
            <label>Новый материал
              <input type="text" maxLength={240} value={expected} onChange={event => update({ expected: event.target.value })} />
            </label>
          </div>}
        </>}
      </> : <div className="engineering-fields">
        {fields.map(([key, title, example]) => <label key={key}>{title}
          <textarea maxLength={1200} rows={2} placeholder={example} value={details[key] ?? ''}
            onChange={event => update({ details: { ...details, [key]: event.target.value } })} />
        </label>)}
      </div>}
    </section>
    <label>Комментарий
      <textarea rows={2} placeholder="Необязательно" maxLength={1000} value={comment}
        onChange={event => update({ comment: event.target.value })} />
    </label>
    {!!missing.length && <div className="engineering-questions" role="status">
      <strong>Что уточнить</strong>
      <p>{missing.map(item => item[0].toUpperCase() + item.slice(1) + '.').join(' ')}</p>
    </div>}
    {current?.confirmed && <p>Новая запись заменит текущее решение. Сохранение черновика снимет подтверждение.</p>}
    <div className="engineering-actions">
      {onCancel && <button type="button" className="button secondary" onClick={onCancel}>
        {restored ? 'Отменить ввод' : 'Отмена'}
      </button>}
      <button type="button" className="button secondary" disabled={blocked || invalidMaterial}
        onClick={() => submit(false)}>Сохранить черновик</button>
      <button type="button" className="button primary" disabled={blocked || !!missing.length}
        onClick={() => submit(true)}>{reference ? 'Подтвердить эталон' : 'Подтвердить параметры'}</button>
    </div>
  </>;
}
