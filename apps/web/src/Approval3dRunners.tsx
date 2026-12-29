import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronUp, LoaderCircle, Ruler } from 'lucide-react';
import type { DrawerBox } from '../../../scripts/approval3d/drawer-box.mjs';
import { ApiError, errorText } from './api';
import type { PhotoModel } from './approval3d-api';
import { boxFields } from './approval3d-drawer-box';
import { canPickRunners, previewRunners, type RunnerChoice, type RunnerPreview } from './approval3d-runner-api';
import { axisExact, axisModelText } from './approval3d-sections';
import type { SessionExpired } from './use-cad-read';

type Controls = { hasChanges: boolean; disabled: boolean; onApply: (choice: RunnerChoice) => void };

function BoxMeasures({ box, saved }: { box: DrawerBox; saved?: DrawerBox }) {
  const values = (item: DrawerBox) => [
    item.bottom === 'insetRear' ? 'вкладное' : 'накладное',
    ...boxFields.map(([key]) => item[key] === undefined ? 'по проёму' : axisExact(item[key]) + ' мм'),
  ];
  const labels = ['Вид дна', ...boxFields.map(([, , name]) => name)];
  const current = saved && values(saved);
  const target = values(box);
  if (!current) return <dl className="runner-measures">
    {labels.map((label, index) => <div key={label}><dt>{label}</dt><dd>{target[index]}</dd></div>)}
  </dl>;
  return <table className="runner-comparison" aria-label="Замеры коробов">
    <thead><tr><th scope="col">Параметр</th><th scope="col">Сейчас</th><th scope="col">По образцу</th></tr></thead>
    <tbody>{labels.map((label, index) => <tr key={label}>
      <th scope="row">{label}</th><td>{current[index]}</td>
      <td>{current[index] === target[index] ? target[index] : <strong>{target[index]}</strong>}</td>
    </tr>)}</tbody>
  </table>;
}

export function RunnerOptions({ preview, saved, hasChanges, disabled, onApply }: Controls & {
  preview: RunnerPreview; saved?: DrawerBox;
}) {
  const [confirmed, setConfirmed] = useState<string>();
  const { count, items } = preview.report;
  return <div className="runner-options">
    <div>
      <h3>Предварительный подбор для всех ящиков</h3>
      <p>Направляющие не установлены. Артикул не сохраняется в модели. Положение клипс и зацепов
        пока расчётное. Крепление и присадку нужно проверить отдельно.</p>
    </div>
    {hasChanges && <div className="engineering-questions">Есть неотправленные правки. Сначала отправьте их
      или отмените в чате, затем проверьте размеры заново.</div>}
    {items.map(({ maker, article, status, nominalMm, physicalDepthMm, minimumGap, box, issues, measured }) => {
      const change = status === 'change';
      const checked = confirmed === article;
      const dimensions = <BoxMeasures box={box} saved={status === 'fits' ? undefined : saved} />;
      return <article key={article} className="runner-option" data-runner-option={article} data-runner-status={status}>
        <header>
          <h3>{maker} {article}</h3>
          <strong>{axisExact(nominalMm)} мм</strong>
        </header>
        <p>Для установки нужна свободная глубина от {axisModelText(physicalDepthMm)} мм.{' '}
          {status === 'blocked' ? `Ящиков в изделии ${count}.` : `Проверено ящиков ${measured} из ${count}.`}</p>
        <strong className="runner-status">{change ? 'Подставить размеры в новую редакцию' :
          status === 'fits' ? 'Короба подходят по замерам' : 'Пересчёт недоступен'}</strong>
        {status === 'blocked' ? <>
          <ul>{issues.map((text, index) => <li key={index}>{text}</li>)}</ul>
          <details><summary>Размеры по образцу</summary>{dimensions}</details>
        </> : <>
          {minimumGap && <p>Минимальные размеры в расчёте. Глубина проёма {axisModelText(minimumGap.depthMm)} мм,
            ширина {axisModelText(minimumGap.widthMm)} мм, высота боковины {axisModelText(minimumGap.wallHeightMm)} мм.</p>}
          {dimensions}
          {change ? <>
            <p>Изменятся короба всех ящиков. Фасады, ручки и габариты изделия сохранятся.</p>
            {!hasChanges && <>
              <label className="engineering-check">
                <input type="checkbox" name="runnerConfirmed" checked={checked} disabled={disabled}
                  onChange={event => setConfirmed(event.currentTarget.checked ? article : undefined)} />
                <span>Разрешаю заменить {saved ? 'подтверждённые замеры' : 'размеры коробов'} всех ящиков ({count})
                  {' '}по образцу {article}</span>
              </label>
              <button type="button" className="button primary" disabled={!checked || disabled}
                onClick={() => { if (checked && !disabled) onApply({ preview, article }); }}>Пересчитать ящики</button>
            </>}
          </> : <p>Повторный пересчёт не нужен.</p>}
        </>}
      </article>;
    })}
  </div>;
}

export function RunnerPicker({ project, hasChanges, disabled, onExpired, onApply }: Controls & {
  project: PhotoModel; onExpired: SessionExpired;
}) {
  const id = useId();
  const controller = useRef<AbortController | null>(null);
  const [state, setState] = useState<{ preview?: RunnerPreview; error?: string }>();
  function cancel() {
    controller.current?.abort();
    controller.current = null;
  }
  useLayoutEffect(() => {
    setState(undefined);
    return cancel;
  }, [project, hasChanges, disabled]);
  if (!canPickRunners(project)) return null;

  async function check() {
    if (disabled || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    const timeout = window.setTimeout(() => request.abort(), 60_000);
    setState({});
    try {
      const preview = await previewRunners(project, request.signal);
      if (controller.current === request) setState({ preview });
    } catch (reason) {
      if (controller.current !== request) return;
      if (reason instanceof ApiError && reason.status === 401) return onExpired(reason);
      setState({ error: request.signal.aborted ? 'Время ожидания истекло. Повторите проверку.' : errorText(reason) });
      controller.current = null;
    } finally { window.clearTimeout(timeout); }
  }
  return <section className="runner-picker" aria-label="Направляющие ящиков">
    <div className="runner-toolbar">
      <button type="button" className="button secondary" disabled={disabled} aria-expanded={!!state} aria-controls={id}
        onClick={() => {
          if (!state) return void check();
          cancel();
          setState(undefined);
        }}>{state ? <><ChevronUp size={16} aria-hidden="true" />Скрыть подбор</> :
          <><Ruler size={16} aria-hidden="true" />Подобрать направляющие</>}</button>
      {!state && <p>Проверить размеры всех ящиков без изменения модели</p>}
    </div>
    <div id={id} hidden={!state}>
      {state && (state.preview ?
        <RunnerOptions preview={state.preview} saved={project.revision.requirements?.drawerBox}
          hasChanges={hasChanges} disabled={disabled} onApply={onApply} /> :
        state.error ? <div className="runner-toolbar">
          <p role="alert">{state.error}</p>
          <button type="button" className="button secondary" onClick={() => void check()}>Проверить ещё раз</button>
        </div> : <p role="status" className="photo-wait">
          <LoaderCircle className="spin" size={16} aria-hidden="true" />Сверяем короба с образцами направляющих…</p>)}
    </div>
  </section>;
}
