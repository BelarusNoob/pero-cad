import { Download, FileBox } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import type { Decision } from './approval3d-engineering-api';
import { assemblyBlock, assemblyOffset, assemblySample, downloadAssembly, previewAssembly } from './approval3d-assembly-api';
import type { AssemblyContext, AssemblyReport, AssemblySource } from './approval3d-assembly-api';
import { AssemblyChoices, mm, pairLabels, type Fields } from './Approval3dAssemblyChoices';
import { AssemblyResult } from './Approval3dAssemblyResult';

type Props = { project: PhotoModel; current: Decision | null; onUnavailable: (reason: ApiError) => void };
type FormProps = { ctx: AssemblyContext; onUnavailable: Props['onUnavailable'] };
const initial = { pairs: [], start: '', end: '' };
const progress = {
  read: 'Проверяем файл на устройстве…',
  inspect: 'Ищем крепления в образце…',
  calculate: 'Сверяем стыки, оси и ход деталей…',
  download: 'Повторно проверяем сборку и файл…',
};

function selectionFor(choices: AssemblyReport, { sample, pairs, start, end }: Fields) {
  const startMm = assemblyOffset(start), endMm = assemblyOffset(end);
  if (!sample || !sample.hasMesh || sample.faceMm !== choices.carcassThicknessMm ||
      sample.edgeMm !== choices.carcassThicknessMm || !pairs.length || !startMm || (end.trim() && !endMm) ||
      pairs.length * (endMm ? 2 : 1) > 512) return;
  return { choices, pairs, sample, offsets: { startMm, ...(endMm && { endMm }) } };
}

function saveFile(file: File) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  try { link.click(); }
  finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
}

function AssemblyForm({ ctx, onUnavailable }: FormProps) {
  const pending = useRef<AbortController | null>(null);
  const [action, setAction] = useState<keyof typeof progress>();
  const [source, setSource] = useState<AssemblySource>();
  const [choices, setChoices] = useState<AssemblyReport>();
  const [fields, setFields] = useState<Fields>(initial);
  const [report, setReport] = useState<AssemblyReport>();
  const [accepted, setAccepted] = useState(false);
  const [receipt, setReceipt] = useState('');
  const [error, setError] = useState('');
  const next = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const { scene, number, actual } = ctx.revision;
  const selection = choices && selectionFor(choices, fields);
  const count = fields.pairs.length * (fields.end.trim() ? 2 : 1);

  useLayoutEffect(() => () => pending.current?.abort(), []);
  function focus(target: HTMLElement | null) {
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    }
  }
  useLayoutEffect(() => { if (choices) focus(next.current); }, [choices]);
  useLayoutEffect(() => { if (report) focus(result.current); }, [report]);
  useLayoutEffect(() => { if (error || receipt) focus(notice.current); }, [error, receipt]);

  function change(patch: Partial<Fields>) {
    setFields(prev => ({ ...prev, ...patch }));
    setReport(undefined);
    setAccepted(false);
    setError('');
  }

  function clear() {
    setSource(undefined);
    setChoices(undefined);
    setFields(initial);
    setAccepted(false);
    setReport(undefined);
    setError('');
    setReceipt('');
  }

  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setAction(undefined);
    setReport(undefined);
    setAccepted(false);
    setError('Проверка отменена. Для продолжения запустите её заново.');
  }

  async function run(step: keyof typeof progress, file?: File) {
    if (pending.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 90_000);
    setAction(step);
    setError('');
    if (step !== 'download') setReport(undefined);
    setAccepted(false);
    try {
      if (step === 'read' && file) {
        clear();
        const picked = await assemblySample(file);
        signal.throwIfAborted();
        setSource(picked);
      } else if (step === 'inspect' && source) {
        const first = await previewAssembly(ctx, source, signal);
        signal.throwIfAborted();
        setChoices(first);
        setFields({ ...initial, sample: first.samples.length === 1 ? first.samples[0] : undefined });
      } else if (step === 'calculate' && source && selection) {
        const plan = await previewAssembly(ctx, source, signal, selection);
        signal.throwIfAborted();
        setReport(plan);
      } else if (step === 'download' && source && selection && report?.status === 'review' && accepted) {
        const copy = await downloadAssembly(ctx, source, signal, selection, report);
        signal.throwIfAborted();
        saveFile(copy);
        clear();
        setReceipt(`Файл ${copy.name} передан для скачивания. Стыков проверено ${selection.pairs.length}, установок ` +
          `${report.placements.length}. Откройте копию в БАЗИСе. Выпуск в цех заблокирован.`);
      }
    } catch (reason) {
      if (pending.current !== controller) return;
      setReport(undefined);
      if (reason instanceof ApiError && [401, 403, 404, 409, 410].includes(reason.status)) onUnavailable(reason);
      else setError(signal.aborted ? 'Время ожидания истекло. Повторите проверку.' : errorText(reason));
    } finally {
      window.clearTimeout(timer);
      controller.abort();
      if (pending.current === controller) {
        pending.current = null;
        setAction(undefined);
      }
    }
  }

  return <div className="assembly-form">
    <section className="engineering-section">
      <h3>Проверочная сборка B3D</h3>
      <p>Редакция {number}, решение №{ctx.decision.number}. Только выбранные стыки боковин с дном или крышкой.</p>
      {actual && <p>Ширина {mm(actual.width)}, высота {mm(actual.height)}, глубина с ручками {mm(actual.depth)}.
        Толщина плит {mm(ctx.revision.carcass!.thicknessMm)}.</p>}
      <p>Выберите отдельный образец стыка двух плит с крепежом в B3D 10.13 до 32 МиБ.
        Эталон всего изделия остаётся на устройстве.</p>
      <p className="assembly-privacy">Образец отправляется в PERO CAD для проверки, расчёта и скачивания.
        К проекту не прикрепляется и не передаётся ИИ.</p>
      <div className="engineering-actions">
        <label className="button secondary engineering-file"><FileBox size={16} aria-hidden="true" />
          {source ? 'Заменить образец' : 'Выбрать образец B3D'}
          <input type="file" accept=".b3d" disabled={!!action} onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void run('read', file);
          }} />
        </label>
        {source && <button className="assembly-link" type="button" disabled={!!action} onClick={clear}>Убрать образец</button>}
      </div>
      {source && <p className="assembly-filename"><bdi>{source.file.name}</bdi> ({source.file.size.toLocaleString('ru-RU')} байт)</p>}
      {source && source.hash === ctx.decision.referenceSha256 && <p className="assembly-note">
        Вы выбрали тот же файл, что и для эталона. При проверке он будет передан целиком.
        Чтобы сохранить эталон на устройстве, замените образец.</p>}
      {source && !choices && <button type="button" className="button primary" disabled={!!action}
        onClick={() => void run('inspect')}>Проверить образец</button>}
    </section>
    {choices && <div ref={next} tabIndex={-1} className="assembly-stage">
      {!choices.samples.length || !choices.pairs.length ? <p role="alert">
        {choices.issues.filter(issue => !/^(Выберите|Укажите)/u.test(issue)).join(' ') || 'Нет подходящих стыков.'}
      </p> : <fieldset disabled={!!action}>
        <AssemblyChoices samples={choices.samples} thickness={choices.carcassThicknessMm}
          labels={pairLabels(scene, choices.pairs)} fields={fields} change={change} />
        <section className="engineering-section">
          {((fields.start && !assemblyOffset(fields.start)) || (fields.end.trim() && !assemblyOffset(fields.end))) &&
            <p role="alert">Введите положительное число без округления. Используйте запятую или точку.</p>}
          {count > 512 && <p role="alert">Выберите меньше стыков. За раз можно проверить до 512 установок.</p>}
          <div className="assembly-toolbar">
            <p aria-live="polite">Стыков выбрано {fields.pairs.length} из {choices.pairs.length}
              {selection && ', установок ' + count}</p>
            <button type="button" className="button primary" disabled={!selection || !!action}
              onClick={() => void run('calculate')}>Рассчитать крепления</button>
          </div>
        </section>
      </fieldset>}
    </div>}
    {report && selection && <div ref={result} tabIndex={-1} className="assembly-stage">
      <AssemblyResult scene={scene} report={report} selection={selection} />
      {report.status === 'review' && <section className="engineering-section assembly-confirm">
        <label className="engineering-check">
          <input type="checkbox" checked={accepted} disabled={!!action} onChange={event => setAccepted(event.target.checked)} />
          Материалы обеих плит и крепёж проверены
        </label>
        <p>Подтверждаю образец и все выбранные места для решения №{ctx.decision.number}.
          Для повторной проверки перед скачиванием образец отправится ещё раз.</p>
        <div className="assembly-toolbar"><strong>Установок {report.placements.length}</strong>
          <button type="button" className="button primary" disabled={!accepted || !!action}
            onClick={() => void run('download')}><Download size={16} aria-hidden="true" />Подтвердить и скачать B3D</button>
        </div>
      </section>}
    </div>}
    {action && <div className="assembly-toolbar"><p role="status">{progress[action]}</p>
      <button type="button" className="assembly-link" onClick={cancel}>Отменить</button></div>}
    {(error || receipt) && <p tabIndex={-1} ref={notice} role={error ? 'alert' : 'status'}>{error || receipt}</p>}
  </div>;
}

export function Approval3dAssembly({ project, current, onUnavailable }: Props) {
  const [open, setOpen] = useState(false);
  const block = assemblyBlock(project.revision, current);
  if (!current || block) return <div className="assembly-block">
    <strong>Крепёж по образцу</strong><p>{block}</p>
  </div>;
  return <details className="approval-assembly" open={open}>
    <summary onClick={event => { event.preventDefault(); setOpen(value => !value); }}>Крепёж по образцу</summary>
    {open && <AssemblyForm ctx={{ projectId: project.id, revision: project.revision, decision: current }}
      onUnavailable={onUnavailable} />}
  </details>;
}
