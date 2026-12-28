import { useState } from 'react';
import type { SectionAxisReport } from '../../../scripts/approval3d/section-axes.mjs';
import type { PhotoModel, PhotoRequirements } from './approval3d-api';
import { axisExact, axisGroups, axisKey, axisModelText, axisOf, axisRounded, axisTitle,
  changedAxes, initialAxes, parseAxis } from './approval3d-sections';

type Revision = PhotoModel['revision'];
type Row = { report: SectionAxisReport; width: number };

function label(report: SectionAxisReport, n: number) {
  if (report.kind === 'open') return `Перегородка ${n}`;
  if (report.pairSeams.includes(n)) return `Шов ${n} внутри пары без перегородки`;
  return `Шов ${n} по оси перегородки`;
}

function Measure({ x, signed = false }: { x: number; signed?: boolean }) {
  const shown = axisRounded(x);
  if (shown === (signed ? axisExact(x) : axisModelText(x))) return <>{shown}</>;
  return <span className="photo-axis-reading" tabIndex={0} title={axisExact(x)}>
    <span>≈ {shown}</span><span>{axisExact(x)}</span>
  </span>;
}

function Scale({ report, width, edit, notice }: Row & { edit?: number[]; notice?: string }) {
  const edges = [report.leftMm, ...(edit ?? report.xMm), report.rightMm];
  const percent = (x: number) => `${100 * x / width}%`;
  return <>
    <div className="photo-axis-heading">
      <strong>{axisTitle(report, report.linkedRows)}</strong>
      {notice ? <span data-state="model">По модели</span>
        : edit ? <span data-state="editing">Правка</span>
        : <span data-state={report.status}>{report.status === 'confirmed' ? 'Подтверждено' : 'Предложение'}</span>}
    </div>
    <div aria-hidden="true">
      <div className="photo-axis-scale">
        {edges.slice(1).map((right, i) => <span key={i} style={{ left: percent(edges[i]), width: percent(right - edges[i]) }}
          className={report.pairSeams.includes(i) ? 'photo-axis-pair' : undefined}>
          {i + 1}
        </span>)}
      </div>
      <div className="photo-axis-ends"><span>0</span><span>{axisModelText(width)} мм</span></div>
    </div>
    {(report.leftMm !== 0 || report.rightMm !== width) &&
      <small>Наружные грани боковин на отметках <Measure x={report.leftMm} /> и <Measure x={report.rightMm} /> мм</small>}
    {notice && <p className="photo-axis-notice" role="status">{notice}</p>}
  </>;
}

function Origin() {
  return <p>Вид спереди. Измеряйте X в мм от крайней левой точки изделия с учётом свеса крышки до середины шва или перегородки.
    Ряды каждого вида идут сверху вниз, номера на схеме слева направо.</p>;
}

export function AxisReport({ revision, verified = false }: { revision: Revision; verified?: boolean }) {
  const rows = axisGroups(revision).filter(row => !verified || row.status === 'confirmed');
  if (!rows.length) return null;
  return <section className="photo-axis-report">
    <h3>Разбивка секций</h3>
    {verified && <p>Сервер сверил заданные оси с эскизом B3D с допуском 0,001 мм. Ниже размеры модели редакции {revision.number}.</p>}
    <Origin />
    {rows.map(report => {
      const requested = axisOf(revision.requirements?.sectionAxes, report);
      const points = [report.leftMm, ...report.xMm, report.rightMm];
      return <div key={axisKey(report)} className="photo-axis-group">
        <Scale report={report} width={revision.scene.size[0]} />
        <table>
          <thead><tr><th>Ось X, мм</th><th>Задано</th><th>По модели</th></tr></thead>
          <tbody>{report.xMm.map((x, i) => <tr key={i}>
            <th scope="row">{label(report, i + 1)}</th>
            <td>{requested ? <Measure x={requested.xMm[i]} signed /> : 'Не задано'}</td>
            <td><Measure x={x} /></td>
          </tr>)}</tbody>
        </table>
        <small>Расстояния между границами яруса и осями, мм</small>
        <ol>{points.slice(1).map((end, i) => <li key={i}><Measure x={end - points[i]} /></li>)}</ol>
      </div>;
    })}
  </section>;
}

// Схема подсказывает положение осей. Проверка проёмов и остальных деталей остаётся за пересчётом.
function preview(report: SectionAxisReport, initial: number[], base: number[], edits: Record<string, string>,
  width: number | undefined, modelWidth: number) {
  const key = axisKey(report);
  const xMm: number[] = [];
  if (width !== undefined && width !== modelWidth) {
    return { notice: !Number.isFinite(width) || width <= 0
      ? 'Показана сохранённая модель. Проверьте ширину изделия.'
      : 'Показана сохранённая модель. После пересчёта по новой ширине проверьте разбивку.' };
  }
  for (const [i, x] of initial.entries()) {
    const raw = edits[`axis-${key}-${i + 1}`];
    const n = raw === undefined ? x : parseAxis(raw.trim());
    if (n == null || n <= (xMm.at(-1) ?? report.leftMm) || n >= report.rightMm) {
      return { notice: 'Показана сохранённая модель. Проверьте координаты и их порядок слева направо.' };
    }
    xMm.push(n);
  }
  if (xMm.every((x, i) => x === base[i])) return {};
  const edges = [report.leftMm, ...xMm, report.rightMm];
  for (const n of report.pairSeams) {
    const middle = (edges[n - 1] + edges[n + 1]) / 2;
    if (Math.abs(edges[n] - middle) > Math.min(1e-8, Number.EPSILON * 16 * Math.max(1, report.rightMm))) {
      return { notice: `Показана сохранённая модель. Шов ${n} должен находиться посередине пары на отметке ${axisExact(middle)} мм.` };
    }
  }
  return { edit: xMm };
}

export function AxisFields({ revision, value, error, width }: {
  width?: number;
  revision: Revision;
  value: PhotoRequirements;
  error?: { key: string; message: string };
}) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const groups = axisGroups(revision);
  if (!groups.length) return null;
  const pending = changedAxes(value.sectionAxes, revision.requirements?.sectionAxes);
  return <section className="photo-axis-editor">
    <input type="hidden" name="sectionRevision" value={revision.id} />
    <h3>Разбивка секций</h3>
    <Origin />
    {width == null && error?.key !== 'width' &&
      <p><strong>Подтвердите ширину изделия</strong> перед выбором рядов. По модели она составляет {axisModelText(revision.scene.size[0])} мм.</p>}
    <p>Исправьте нужные числа и отметьте только те ряды, которые подтверждаете. Прежние замеры остальных рядов сохранятся.</p>
    {groups.map(report => {
      const key = axisKey(report);
      const linked = report.linkedRows.length > 1;
      const check = 'confirm-' + key;
      const title = axisTitle(report, report.linkedRows);
      const entered = axisOf(value.sectionAxes, report);
      const initial = entered?.xMm ?? report.xMm;
      const base = initialAxes(report, revision.requirements?.sectionAxes);
      const modelWidth = revision.scene.size[0];
      return <div key={key} className="photo-axis-group" role="group" aria-label={title}>
        <Scale report={report} width={modelWidth} {...preview(report, initial, base, edits, width, modelWidth)} />
        {linked && <p>Общие перегородки. Оси изменятся сразу во всех указанных рядах.</p>}
        {initial.map((x, i) => {
          const field = `axis-${key}-${i + 1}`;
          const name = label(report, i + 1);
          const exact = axisExact(x);
          const short = axisRounded(x);
          const overlay = short !== exact && edits[field] === undefined;
          const prefix = entered || short !== axisModelText(x) ? '≈ ' : '';
          return <label key={field}>
            <span>{name}<small>По модели <Measure x={report.xMm[i]} /> мм</small></span>
            <span className="photo-axis-number">
              <input name={field} inputMode="decimal" maxLength={32} value={edits[field] ?? exact}
                onChange={event => setEdits({ ...edits, [field]: event.currentTarget.value })}
                aria-label={`${title}, ${name.toLowerCase()}, мм`}
                title={overlay ? `Точное значение ${exact} мм` : undefined}
                aria-invalid={error?.key === field} aria-describedby={error?.key === field ? 'parameter-error' : undefined} />
              {overlay && <span className="photo-axis-overlay" aria-hidden="true">{prefix}{short}</span>}
            </span>
            {error?.key === field && <span id="parameter-error" role="alert">{error.message}</span>}
          </label>;
        })}
        <label className="photo-axis-check">
          <input type="checkbox" name={check} defaultChecked={!!axisOf(pending, report)}
            aria-invalid={error?.key === check} aria-describedby={error?.key === check ? 'parameter-error' : undefined} />
          {linked ? `Подтвердить для рядов ${report.linkedRows.join(', ')}` : 'Подтвердить разбивку'}
          {error?.key === check && <span id="parameter-error" role="alert">{error.message}</span>}
        </label>
      </div>;
    })}
  </section>;
}
