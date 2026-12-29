import { locations, measurements, type Fields } from './approval3d-assembly-form';
import { assemblyOffset, type AssemblyReport } from './approval3d-assembly-api';
import { envelopeNotice } from './approval3d-assembly-verify';

function SectionGuide() {
  return <svg className="assembly-guide" viewBox="0 0 280 118" role="img"
    aria-label="Условный разрез. Выступ и глубина отсчитываются от наружной пласти. Диаметр измеряется поперёк оси.">
    <rect x="82" y="27" width="72" height="82" fill="#b0d2c9" />
    <rect x="154" y="35" width="120" height="66" fill="#f5e8cd" />
    <path d="M154 35V101 M82 27V109" stroke="#154d42" strokeWidth="2" />
    <rect x="37" y="46" width="192" height="44" strokeDasharray="5 3" fill="none" stroke="#932f0f" strokeWidth="2"/>
    <path d="M24 68H266" stroke="#526962" strokeDasharray="8 3 2 3" />
    <path d="M37 41V18 M82 27V18 M229 41V18 M37 23H229 M31 46H17 M31 90H17 M22 46V90"
      fill="none" stroke="#213e39" />
    <g fontSize="13" fill="#213e39" textAnchor="middle">
      <text x="49" y="15">Выступ</text><text x="155" y="15">Глубина</text>
      <text transform="translate(14 68) rotate(-90)">Диаметр</text>
      <text x="118" y="62">Боковина</text><text x="191" y="62">Торец</text>
    </g>
  </svg>;
}

const labels = {
  diameter: 'Наружный диаметр, мм', projection: 'Выступ наружу, мм', insertion: 'Глубина внутрь, мм',
} as const;

export function EnvelopeFields({ fields, change }: { fields: Fields; change: (patch: Partial<Fields>) => void }) {
  const valid = measurements(fields);
  const ready = !!locations(fields);
  const invalid = (key: keyof typeof labels) => !!fields[key] && assemblyOffset(fields[key]!, key === 'projection') === undefined;
  return <section className="engineering-section assembly-envelope">
    <h3>Габарит крепежа</h3>
    <div className="assembly-guide-row">
      <SectionGuide />
      <div>
        <p>Пунктиром показан условный габарит. Для диаметра удвойте наибольшее расстояние от оси до края.
          Учтите головку, шайбу и выступы с любой стороны.</p>
        <p>От наружной пласти боковины измерьте выступ наружу и глубину до конца крепежа внутри.
          При посадке заподлицо или глубже введите 0 для выступа.</p>
      </div>
    </div>
    <div className="assembly-measures">
      {(['diameter', 'projection', 'insertion'] as const).map(key =>
        <label key={key}>{labels[key]}<input type="text" inputMode="decimal" autoComplete="off" disabled={!ready}
          aria-invalid={invalid(key)} value={fields[key] ?? ''} onChange={event => change({ [key]: event.target.value })} /></label>)}
    </div>
    <p>Укажите размеры установленного крепежа. Полная длина и размеры сверления для этих полей не подходят.</p>
    {(invalid('diameter') || invalid('projection') || invalid('insertion')) &&
      <p role="alert">Введите положительное число без округления, с точкой или запятой. Ноль допустим только для выступа.</p>}
    {!ready && <p>Сначала выберите стыки и задайте отступы. При их изменении размеры сбросятся.</p>}
    <label className="engineering-check">
      <input type="checkbox" disabled={!valid || !ready}
        checked={fields.confirmed === true} onChange={event => change({ confirmed: event.target.checked })} />
      Подтверждаю три размера крепежа для выбранных стыков
    </label>
  </section>;
}

const exact = (n: number) => String(n).replace('.', ',').replace(/^-/, '−');

export function EnvelopeResult({ report }: { report: AssemblyReport }) {
  const values = report.envelope, local = report.bounds?.localEnvelope;
  if (!values) return null;
  const labels = { entered: 'Ввод сотрудника', catalog: 'Каталог и отверстия', combined: 'Общие границы' };
  return <section className="engineering-section">
    <strong>Габарит по замерам сотрудника</strong>
    <div>Диаметр {exact(values.diameterMm)} мм, выступ {exact(values.projectionMm)} мм,
      глубина {exact(values.insertionMm)} мм.</div>
    <p>{envelopeNotice}</p>
    {local && <details className="assembly-points">
      <summary>Границы контроля, мм</summary>
      <p>Начало отсчёта на наружной пласти. X направлена внутрь, Y и Z поперёк оси крепежа.</p>
      <dl className="assembly-limits">
        {(['entered', 'catalog', 'combined'] as const).map(key =>
          <div key={key}><dt>{labels[key]}</dt><dd>
            {local[key].min.map((value, i) => <span key={i}>{'XYZ'[i]} от {exact(value)} до {exact(local[key].max[i])}</span>)}
          </dd></div>)}
      </dl>
    </details>}
  </section>;
}
