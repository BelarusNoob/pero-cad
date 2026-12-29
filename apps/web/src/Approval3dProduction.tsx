import { useLayoutEffect, useRef, useState } from 'react';
import { ClipboardCheck, LoaderCircle, RefreshCw, ShieldAlert } from 'lucide-react';
import { ApiError, errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import { invalidatesProduction, prepareProduction, ProductionTemporaryError,
  type ProductionConsent, type ProductionPreview } from './approval3d-production-api';
import { ProductionMeasures, ProductionResult } from './Approval3dProductionResult';
import { RunnerPicker } from './Approval3dRunners';
import type { RunnerChoice } from './approval3d-runner-api';
import { saveFile } from './Approval3dSketch';
import { Dialog } from './Dialog';
import type { SessionExpired } from './use-cad-read';

type Props = {
  project: PhotoModel; hasChanges: boolean; disabled: boolean; onExpired: SessionExpired;
  onApplyRunners: (choice: RunnerChoice) => void;
};
type State = {
  preview?: ProductionPreview; busy?: 'prepare' | 'copy'; error?: string; downloaded?: string; choice?: RunnerChoice; stale?: true;
};

export function Approval3dProduction({ project, hasChanges, disabled, onExpired, onApplyRunners }: Props) {
  const { revision } = project;
  const [state, setState] = useState<State>();
  const [runnerBusy, setRunnerBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const title = useRef<HTMLDivElement>(null);

  function cancel() {
    pending.current?.abort();
    pending.current = null;
  }

  useLayoutEffect(() => {
    setState(undefined);
    setRunnerBusy(false);
    return cancel;
  }, [project, disabled, hasChanges]);

  function close() {
    cancel();
    setRunnerBusy(false);
    setState(undefined);
  }

  function invalidate(error: string) {
    setRunnerBusy(false);
    setState({ error, stale: true });
    title.current?.focus();
  }

  async function run(consent?: ProductionConsent) {
    if (pending.current || disabled || runnerBusy) return;
    const preview = consent && state?.preview;
    const choice = preview && state?.choice;
    if (consent && !preview) return;
    const controller = new AbortController();
    pending.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 120_000);
    setState({ preview, choice, busy: preview ? 'copy' : 'prepare' });
    if (!preview) title.current?.focus();
    try {
      if (preview && consent) {
        const file = await preview.download(consent, controller.signal);
        if (pending.current !== controller || controller.signal.aborted) return;
        saveFile(file);
        setState({ preview, choice, downloaded: file.name });
      } else {
        const result = await prepareProduction(project, controller.signal);
        if (pending.current === controller && !controller.signal.aborted) setState({ preview: result });
      }
    } catch (reason) {
      if (pending.current !== controller) return;
      if (reason instanceof ApiError && reason.status === 401) return onExpired(reason);
      if (preview && invalidatesProduction(reason)) return invalidate(errorText(reason));
      const temporary = !(reason instanceof ApiError) || reason instanceof ProductionTemporaryError;
      setState({ preview: temporary ? preview : undefined, choice: temporary ? choice : undefined,
        error: controller.signal.aborted ? 'Время ожидания истекло. Повторите попытку.' : errorText(reason) });
      if (!temporary) title.current?.focus();
    } finally {
      window.clearTimeout(timeout);
      if (pending.current === controller) pending.current = null;
    }
  }

  return <>
    <button className="production-trigger" type="button" aria-haspopup="dialog" disabled={disabled || !!state}
      onClick={() => void run()}><ClipboardCheck size={17} aria-hidden="true" />Подготовить к производству</button>
    {state && <Dialog title="Подготовка к производству" wide onClose={close}>
      <div className="engineering production" onDrop={event => { event.stopPropagation(); event.preventDefault(); }}>
        <div tabIndex={-1} ref={title} className="engineering-heading">
          <h3>Редакция {revision.number}</h3>
          <p><ShieldAlert size={16} aria-hidden="true" />Выпуск в цех недоступен</p>
        </div>
        {hasChanges && <div className="engineering-questions">В расчёте только сохранённая редакция {revision.number}.
          Неотправленные правки в неё не входят.</div>}
        {!state.stale && <RunnerPicker project={project} hasChanges={hasChanges} disabled={disabled} locked={runnerBusy || state.busy === 'copy'}
          choice={state.choice} onExpired={onExpired} onApply={onApplyRunners}
          onSelect={state.preview?.report.status === 'review' && state.preview.report.drawers > 0 &&
            state.preview.report.drawerDirection === 'front' && !state.preview.report.unclassified && !hasChanges
            ? choice => setState({ ...state, choice }) : undefined} />}
        {state.busy === 'prepare' && <>
          {revision.actual && <ProductionMeasures dimensions={revision.actual} thickness={revision.carcass?.thicknessMm} />}
          <div className="photo-wait" role="status"><LoaderCircle className="spin" size={17} />
            Подбираем образец по толщине корпуса и проверяем стыки…</div>
        </>}
        {state.preview && <ProductionResult report={state.preview.report} busy={state.busy === 'copy'}
          runner={state.choice && { project, production: state.preview, choice: state.choice,
            onExpired, onInvalidate: invalidate, onBusy: setRunnerBusy, busy: runnerBusy }}
          onDownload={consent => void run(consent)} />}
        {state.error && <p role="alert">{state.error}</p>}
        {state.stale && <p>Подбор и подтверждения сброшены. Повторите расчёт и заново сверьте параметры.</p>}
        {state.downloaded && <p role="status">Файл {state.downloaded} передан для скачивания. Выпуск в цех закрыт.</p>}
        <div className="engineering-actions">
          {!state.busy && !runnerBusy && <button className="button secondary" type="button" onClick={() => void run()}>
            <RefreshCw size={16} aria-hidden="true" />Повторить расчёт</button>}
          <button type="button" className="button secondary" onClick={close}>{state.busy || runnerBusy ? 'Отменить' : 'Вернуться к эскизу'}</button>
        </div>
      </div>
    </Dialog>}
  </>;
}
