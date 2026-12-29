import { DraftingCompass, Download, FileSearch, PencilLine, RefreshCw, ShieldAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { ApiError, errorText, unconfirmedResponse } from './api';
import type { PhotoModel } from './approval3d-api';
import { supportWarning } from './approval3d-support';
import { decisions, readJob } from './approval3d-engineering-api';
import type { Decision, DecisionInput, Decisions } from './approval3d-engineering-api';
import { localReport, MissingDimensionsError } from './approval3d-engineering-files';
import { ReportSizes } from './Approval3dEngineeringSizes';
import { Approval3dSketch } from './Approval3dSketch';
import { Approval3dAssembly } from './Approval3dAssembly';
import type { Report } from './approval3d-engineering-files';
import { DecisionEditor, DecisionSummary } from './Approval3dEngineeringEditor';
import type { EditorDraft } from './Approval3dEngineeringEditor';
import { Dialog } from './Dialog';
import { useCadMutation } from './use-cad-mutation';
import type { SessionExpired } from './use-cad-read';
import './approval3d-engineering.css';
import './approval3d-assembly.css';

type Attempt = { draft?: EditorDraft };
type Props = { project: PhotoModel; hasChanges: boolean; onExpired: SessionExpired };

export function Approval3dEngineering({ project, hasChanges, onExpired, disabled }: Props & { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  // Родитель меняет ключ при смене проекта или редакции. Не пишем ввод в хранилища браузера.
  const [recovery, setRecovery] = useState<EditorDraft>();
  const pending = useRef<Attempt | null>(null);

  function close() {
    // Запись могла пройти до отмены HTTP. Сначала покажем сотруднику свежую историю.
    if (pending.current?.draft) setRecovery(pending.current.draft);
    pending.current = null;
    setOpen(false);
  }
  return <>
    <button className="button secondary engineering-trigger" type="button" aria-haspopup="dialog"
      disabled={disabled} onClick={() => setOpen(true)}>
      <DraftingCompass size={16} aria-hidden="true" />БАЗИС
    </button>
    {open && <Dialog title="Проверка в БАЗИСе" wide onClose={close}>
      <Engineering project={project} hasChanges={hasChanges} onExpired={onExpired}
        pending={pending} recovery={recovery} setRecovery={setRecovery} />
    </Dialog>}
  </>;
}

function status(current: Decision | null) {
  if (!current?.confirmed) return 'Требует уточнений';
  return current.mode === 'reference' ? 'Эталон подтверждён' : 'Параметры подтверждены';
}

function History({ history }: { history: Decision[] }) {
  if (!history.length) return null;
  return <details className="engineering-history">
    <summary>История решений ({history.length})</summary>
    {history.map(item => <details key={item.id}>
      <summary>№{item.number} {status(item)}
        <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ru-RU',
          { dateStyle: 'medium', timeStyle: 'short' })}</time>
      </summary>
      <DecisionSummary current={item} />
      {item.questions.length > 0 && <ul>{item.questions.map(question => <li key={question}>{question}</li>)}</ul>}
    </details>)}
  </details>;
}

const statements = {
  matched: 'В отчёте указано совпадение проверенных данных.',
  different: 'В отчёте указаны расхождения.',
  incomplete: 'По отчёту проверка неполная.',
};

function LocalCheck({ current, onDownload }: { current: Decision; onDownload: () => void }) {
  const [report, setReport] = useState<Report>();
  const [failure, setFailure] = useState('');
  const [reading, setReading] = useState(false);
  async function inspect(file: File) {
    setReport(undefined);
    setFailure('');
    setReading(true);
    try {
      if (!file.name.toLowerCase().endsWith('.json') || !file.size || file.size > 2 * 1024 ** 2) throw new Error();
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      setReport(localReport(raw, current));
    } catch (reason) {
      setFailure(reason instanceof MissingDimensionsError ? reason.message :
        'Проверьте формат отчёта, редакцию, решение, размеры и хеш эталона.');
    } finally {
      setReading(false);
    }
  }
  return <section className="engineering-local">
    <h3>Локальная сверка</h3>
    <p>Передайте задание, эталон и копию локальному агенту. Створки и ящики должны быть закрыты.
      Скачанную копию задания нельзя отозвать.</p>
    <div className="engineering-actions">
      <button type="button" className="button primary" onClick={onDownload}><Download size={16} />Скачать задание</button>
      <label className="button secondary engineering-file"><FileSearch size={16} />Открыть локальный отчёт
        <input type="file" accept=".json,application/json" disabled={reading} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void inspect(file);
        }} />
      </label>
    </div>
    <p>Выберите JSON команды compare или отчёт о расхождении размеров из prepare.
      Файл до 2 МиБ останется на устройстве.</p>
    {reading && <p role="status">Читаем отчёт…</p>}
    {failure && <p role="alert">{failure}</p>}
    {report && <div role="status">
      <strong>Локальный отчёт</strong>
      <p><strong className={'engineering-' + report.status}>{statements[report.status]}</strong> Выпуск в цех заблокирован.</p>
      {!report.hasNative && <p>Нет протоколов повторного открытия в БАЗИСе. Сверьте обе модели после открытия.</p>}
      <ReportSizes sizes={report.dimensions} />
      <dl className="engineering-totals">
        <div><dt>Панелей</dt><dd>{report.panels ?? 'неизвестно'}</dd></div>
        <div><dt>Определений отверстий</dt><dd>{report.holes ?? 'неизвестно'}</dd></div>
        {report.differences > 0 && <div><dt>Расхождений в файлах и снимках</dt><dd>{report.differences}</dd></div>}
        {report.issues > 0 && <div><dt>Пропусков в файлах и снимках</dt><dd>{report.issues}</dd></div>}
      </dl>
      <p>Физическая присадка не подтверждена. Происхождение данных не проверено. Решение не изменилось.</p>
      <p>SHA-256 проверяемой модели</p>
      <code>{report.candidateSha256}</code>
    </div>}
  </section>;
}

function Engineering({ project, hasChanges, onExpired, pending, recovery, setRecovery }: Props & {
  pending: RefObject<Attempt | null>;
  recovery?: EditorDraft; setRecovery: (value?: EditorDraft) => void;
}) {
  const { revision } = project;
  const [data, setData] = useState<Decisions>();
  const [edit, setEdit] = useState(false);
  const [error, setError] = useState('');
  const [epoch, setEpoch] = useState(0);
  const { busy, save } = useCadMutation(reason => { setRecovery(); onExpired(reason); });
  const top = useRef<HTMLDivElement>(null);
  const current = data?.current;
  const review = !!recovery && !edit;
  const locked = !data || busy || review;

  function discard() {
    setRecovery();
    setEdit(false);
    setError('');
  }

  function failed(reason: unknown, writing = false) {
    const code = reason instanceof ApiError ? reason.status : 0;
    if ([401, 403, 404, 410].includes(code)) {
      discard();
      setData(undefined);
      setError('Нет доступа к этой редакции.');
      if (reason instanceof ApiError && code === 401) onExpired(reason);
    } else if (code === 409 || (writing && unconfirmedResponse(reason))) {
      setData(undefined);
      setError(code === 409 ? 'Решение изменилось. Обновите историю и сверьте данные.'
        : 'Результат сохранения неизвестен. Обновите историю перед повторной записью.');
    } else {
      setError(errorText(reason));
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    decisions(project, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(reason => {
      if (!controller.signal.aborted) failed(reason);
    });
    return () => controller.abort();
  }, [project, epoch, onExpired]);

  useEffect(() => {
    if (error || data) top.current?.focus({ preventScroll: false });
  }, [error, data, edit]);

  async function record(input: DecisionInput, draft?: EditorDraft) {
    if (locked || pending.current) return;
    const attempt = { draft };
    pending.current = attempt;
    setError('');
    const expectedDecisionId = current?.id ?? null;
    try {
      const result = await save({ input, expectedDecisionId }, (key, signal) =>
        decisions(project, signal, { input, expectedDecisionId, key }));
      if (!result || pending.current !== attempt) return;
      discard();
      setData(result);
    } catch (reason) {
      if (pending.current !== attempt) return;
      if (draft && (unconfirmedResponse(reason) || (reason instanceof ApiError && reason.status === 409))) {
        setRecovery(draft);
        setEdit(false);
      }
      failed(reason, true);
    } finally {
      if (pending.current === attempt) pending.current = null;
    }
  }

  async function download() {
    if (locked || !current?.confirmed || current.mode !== 'reference') return;
    setError('');
    try {
      const job = await save({ job: current.id }, (_, signal) => readJob(project, current, signal));
      if (!job) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(job)], { type: 'application/json' }));
      link.download = 'job.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (reason) {
      failed(reason);
    }
  }

  function revoke(item: Decision) {
    void record({ order: item.order, mode: item.mode, confirmed: false, referenceSha256: item.referenceSha256,
      details: item.details, material: item.material, comment: item.comment });
  }

  return <div className="engineering" onDrop={event => { event.stopPropagation(); event.preventDefault(); }}>
    <div className="engineering-heading" tabIndex={-1} ref={top}>
      <div><p>Редакция {revision.number}{current && ', решение №' + current.number}</p>
        <h3>{revision.scene.name}</h3></div>
      {data && <strong role="status">{status(current ?? null)}</strong>}
    </div>
    <p>Для автоматического подбора крепежа закройте это окно и нажмите «Подготовить к производству»
      в строке выбора редакции. Здесь можно скачать эскиз и проверить образец вручную.</p>
    {error && <p role="alert">{error}</p>}
    {!data && (error ? <button className="button secondary" onClick={() => {
      setEdit(false);
      setError('');
      setEpoch(n => n + 1);
    }}><RefreshCw size={16} />Обновить</button> : <p role="status">Загружаем историю…</p>)}
    {!data && recovery && error && <fieldset disabled>
      <DecisionEditor actual={revision.actual} current={null} restored={recovery} onSave={record} />
    </fieldset>}
    {data && <>
      <p className="engineering-warning"><ShieldAlert size={17} />Нужна проверка в БАЗИСе. Выпуск в цех заблокирован.</p>
      {supportWarning(revision) && <p>Подтверждение решения и сверка файлов не проверяют опору столешницы и её прочность.</p>}
      {hasChanges && <p>Проверяем сохранённую редакцию {revision.number}. Неотправленные правки в чате и параметрах в неё не входят.</p>}
      <Approval3dSketch project={project} disabled={busy} onExpired={onExpired} />
      <fieldset key={current?.id} disabled={busy} aria-busy={busy}>
        {!edit && !review && !busy && <Approval3dAssembly project={project}
          current={data.current} onUnavailable={reason => {
            failed(reason);
            // При сборке 409 также означает, что предыдущая проверка ещё выполняется.
            if (reason.status === 409) setError(reason.message);
          }} />}
        {review ? <>
          <h3>Последняя запись на сервере</h3>
          {current ? <DecisionSummary current={current} /> : <p>Для этой редакции ещё нет решений.</p>}
          <p>Сверьте запись со своими данными. Возврат ввода откроет форму без отправки на сервер.</p>
          <div className="engineering-actions">
            <button type="button" className="button secondary" onClick={discard}>Отменить ввод</button>
            <button type="button" className="button primary" onClick={() => setEdit(true)}>Вернуть мой ввод</button>
          </div>
        </> : current?.confirmed && !edit ? <>
          <DecisionSummary current={current} />
          {current.mode === 'reference' && <LocalCheck current={current} onDownload={() => void download()} />}
          <div className="engineering-actions">
            <button type="button" className="button secondary" onClick={() => setEdit(true)}>
              <PencilLine size={16} />Изменить решение
            </button>
            <button type="button" className="button secondary" onClick={() => revoke(current)}>Снять подтверждение</button>
          </div>
        </> : <DecisionEditor key={recovery ? 'restored' : 'saved'} actual={revision.actual} current={data.current}
          restored={recovery} onDraftChange={recovery ? setRecovery : undefined}
          onSave={record} onCancel={edit ? discard : undefined} />}
      </fieldset>
      {busy && <p role="status">Ждём ответ сервера…</p>}
      <History history={data.history} />
    </>}
  </div>;
}
