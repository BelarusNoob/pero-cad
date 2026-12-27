import { axes, outsideTolerance } from './approval3d-engineering-files';
import type { Report } from './approval3d-engineering-files';

const labels = { width: 'Ширина X', depth: 'Глубина Z', height: 'Высота Y' };
const sources = { reference: 'Эталон', candidate: 'Копия' };
const sides = ['reference', 'candidate'] as const;

export const decimal = (n: number) => String(n).replace('.', ',');

function Measurement({ value }: { value: number }) {
  const rounded = Number(value.toFixed(6));
  return <span title={decimal(value)}>{decimal(rounded || value)}</span>;
}

function deltaText(delta: number, tolerance: number) {
  const magnitude = Math.abs(delta);
  const rounded = Number(magnitude.toFixed(6));
  // После округления отклонение за пределом допуска не должно выглядеть допустимым.
  return (delta < 0 ? '−' : '+') + decimal(rounded <= tolerance ? magnitude : rounded);
}

function FullSizes({ sizes }: { sizes: Report['dimensions'] }) {
  const { expected, status, toleranceMm } = sizes;
  return <section className="engineering-sizes" aria-label="Габариты, мм">
    <h3>Габариты, мм</h3>
    <p>Сверяем до округления. Порог {decimal(toleranceMm)} мм относится только к сравнению геометрии файлов.
      Производственные допуски проверяйте отдельно.</p>
    <div className="engineering-axes">
      {axes.map(axis => <div key={axis}>
        <strong>{labels[axis]}</strong>
        <dl>
          <div><dt>Задано</dt><dd>{decimal(expected[axis])}</dd></div>
          {sides.map(source => {
            const value = sizes[source]?.[axis];
            const different = value !== undefined && outsideTolerance(value, expected[axis]);
            return <div key={source}>
              <dt>{sources[source]}</dt>
              <dd>
                {value === undefined ? <span className="engineering-unknown">Нет данных</span> : <Measurement value={value} />}
                {different && <span className="engineering-delta">{deltaText(value - expected[axis], toleranceMm)}</span>}
              </dd>
            </div>;
          })}
        </dl>
      </div>)}
    </div>
    {status === 'different' && <p>Габариты расходятся с заданием. Проверьте версию и положение модели в БАЗИСе.
      При смене эталона выберите правильный B3D и подтвердите решение заново.</p>}
    {(!sizes.reference || !sizes.candidate) && <p>Не удалось измерить всю геометрию. Сверьте габариты в БАЗИСе вручную.</p>}
    <p>Полный габарит учитывает контуры и толщину панелей, вершины сеток фурнитуры, ручки и другие выступы.</p>
  </section>;
}

function PanelSizes({ sizes }: { sizes: Report['dimensions'] }) {
  if (!sizes.referencePanels && !sizes.candidatePanels) return null;
  return <section className="engineering-panels" aria-label="По контурам панелей">
    <h3>По контурам панелей</h3>
    <p>Справочные размеры до обработки, мм. Без учёта кромок, выборок и фурнитуры.</p>
    {sides.map(source => {
      const panels = source === 'reference' ? sizes.referencePanels : sizes.candidatePanels;
      return panels && <div key={source}>
        <strong>{sources[source]}</strong> Измерено панелей {panels.measured} из {panels.total}
        <dl>{axes.map(axis => <div key={axis}>
          <dt>{labels[axis]}</dt><dd><Measurement value={panels[axis]} /></dd>
        </div>)}</dl>
      </div>;
    })}
  </section>;
}

export function ReportSizes({ sizes }: { sizes: Report['dimensions'] }) {
  return <><FullSizes sizes={sizes} /><PanelSizes sizes={sizes} /></>;
}
