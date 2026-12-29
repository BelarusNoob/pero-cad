import { useLayoutEffect, useRef, useState } from 'react';
import { Download, LoaderCircle } from 'lucide-react';
import { ApiError, errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import { invalidatesProduction, ProductionTemporaryError, type ProductionConsent, type ProductionPreview } from './approval3d-production-api';
import type { RunnerChoice } from './approval3d-runner-api';
import { prepareRunnerAssembly, type RunnerAssembly, type RunnerPose } from './approval3d-runner-assembly-api';
import { axisExact, axisModelText } from './approval3d-sections';
import { doorOpeningWarning, saveFile } from './Approval3dSketch';
import type { SessionExpired } from './use-cad-read';

export type RunnerAssemblyProps = {
  project: PhotoModel; production: ProductionPreview; choice: RunnerChoice;
  busy: boolean; onBusy: (busy: boolean) => void; onExpired: SessionExpired; onInvalidate: (error: string) => void;
};

export function RunnerFiles({ report, doors, confirmed, disabled, onConfirm, onDownload }: {
  report: RunnerAssembly['report']; doors: number; confirmed: boolean; disabled: boolean;
  onConfirm: (checked: boolean) => void; onDownload: (pose: RunnerPose) => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { title.current?.focus(); }, []);
  const { drawers, meshes, runnerAxes, carcassAxes, middleMm, travelMm, clipOffsetZMm } = report;
  return <div data-runner-report="" className="engineering-section">
    <h3 ref={title} tabIndex={-1}>Подготовлены два B3D для сравнения</h3>
    <p>Направляющие <strong>{report.maker} {report.article}, {axisExact(report.nominalMm)} мм</strong>.
      Глубина короба {axisExact(report.boxDepthMm)} мм.</p>
    <dl className="runner-measures">
      <div><dt>Пар направляющих</dt><dd>{drawers}</dd></div>
      <div><dt>Добавлено тел</dt><dd>{meshes}</dd></div>
      <div><dt>Осей механизма</dt><dd>{runnerAxes}</dd></div>
      <div><dt>Осей корпуса</dt><dd>{carcassAxes}</dd></div>
    </dl>
    <p>Ящики зафиксированы в каждом файле. Во втором средняя секция смещена на {axisExact(middleMm)} мм,
      внутренняя относительно неё ещё на {axisModelText(travelMm - middleMm)} мм.
      Полный ход ящика {axisExact(travelMm)} мм.</p>
    <div className="engineering-questions">
      <strong>Только для проверки. Выпуск в цех закрыт.</strong>
      <div>Возможно пересечение заднего зацепа со стенкой. Присадки под винты клипс нет.
        Сквозное сверление по этим осям не задано.</div>
      <div>Проверьте работу доводчика и остальные стыки.</div>
      {doors > 0 && <div>{doorOpeningWarning}</div>}
    </div>
    <label className="engineering-check">
      <input type="checkbox" name="runnerTrialConfirmed" checked={confirmed} disabled={disabled}
        onChange={event => onConfirm(event.currentTarget.checked)} />
      <span>Только для примерки принимаю расчётный сдвиг клипс и осей крепления в задних стенках ящиков
        на {axisExact(clipOffsetZMm)} мм вперёд по Z.</span>
    </label>
    <div className="runner-downloads">
      {(['closed', 'open'] as const).map(pose => <button key={pose} type="button" className="button primary"
        data-runner-pose={pose} disabled={!confirmed || disabled} onClick={() => onDownload(pose)}>
        <Download size={17} aria-hidden="true" />{pose === 'closed' ? 'Закрытые ящики' : 'Выдвинутые ящики'}
      </button>)}
    </div>
  </div>;
}

type State = { trial?: RunnerAssembly; confirmed?: boolean; task?: RunnerPose | 'preview'; file?: string; error?: string };

export default function RunnerAssemblyPanel({
  project, production, choice, consent, disabled, onBusy, onExpired, onInvalidate,
}: RunnerAssemblyProps & {
  disabled: boolean; consent: ProductionConsent;
}) {
  const [state, setState] = useState<State>({});
  const pending = useRef<AbortController | null>(null);
  const { trial, confirmed, task, file, error } = state;
  const option = choice.preview.report.items.find(item => item.article === choice.article);
  useLayoutEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);
  if (option?.status !== 'fits') return null;

  async function run(pose?: RunnerPose) {
    if (pending.current || disabled || (pose && (!trial || !confirmed))) return;
    const controller = new AbortController();
    pending.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 120_000);
    setState({ trial, confirmed, task: pose ?? 'preview' });
    onBusy(true);
    try {
      if (pose && trial && confirmed) {
        const copy = await trial.download(pose, confirmed, controller.signal);
        if (pending.current !== controller || controller.signal.aborted) return;
        saveFile(copy);
        setState({ trial, confirmed, file: copy.name });
      } else {
        const result = await prepareRunnerAssembly(project, production, choice, consent, controller.signal);
        if (pending.current === controller && !controller.signal.aborted) setState({ trial: result });
      }
    } catch (reason) {
      if (pending.current !== controller) return;
      if (reason instanceof ApiError && reason.status === 401) return onExpired(reason);
      if (invalidatesProduction(reason)) return onInvalidate(errorText(reason));
      const temporary = !(reason instanceof ApiError) || reason instanceof ProductionTemporaryError;
      setState({ trial: temporary ? trial : undefined, confirmed: false,
        error: controller.signal.aborted ? 'Время ожидания истекло. Повторите попытку.' : errorText(reason) });
    } finally {
      window.clearTimeout(timer);
      if (pending.current === controller) {
        pending.current = null;
        onBusy(false);
      }
    }
  }

  return <section className="runner-assembly engineering-section" aria-label="Сборка с направляющими">
    {trial ? <RunnerFiles report={trial.report} doors={production.report.doors}
      confirmed={!!confirmed} disabled={disabled || !!task} onConfirm={checked => setState({ trial, confirmed: checked })}
      onDownload={pose => void run(pose)} /> : <>
      <h3>С направляющими {option.maker} {option.article}, {axisExact(option.nominalMm)} мм</h3>
      <p>Для всех ящиков ({option.measured}) планируется по паре направляющих.
        Сравните два фиксированных положения. Сохранённая редакция не изменится.</p>
      <button type="button" className="button primary" disabled={disabled || !!task} data-runner-preview=""
        onClick={() => void run()}>Подготовить два B3D</button>
    </>}
    {task && <p role="status" className="photo-wait"><LoaderCircle className="spin" size={16} aria-hidden="true" />
      {task === 'preview' ? 'Собираем и сверяем оба положения…' : 'Проверяем файл…'}</p>}
    {error && <p role="alert">{error}</p>}
    {file && <p role="status">Файл {file} передан для скачивания.</p>}
  </section>;
}
