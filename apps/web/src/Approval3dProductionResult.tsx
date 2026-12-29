import { lazy, Suspense, useState } from 'react';
import { Download, LoaderCircle } from 'lucide-react';
import type { ProductionReport, ProductionSample } from '../../../scripts/approval3d/production';
import { canDownloadProduction, type ProductionConsent } from './approval3d-production-api';
import { mm } from './Approval3dAssemblyChoices';
import { B3dOpening, doorOpeningWarning } from './Approval3dSketch';
import type { RunnerAssemblyProps } from './Approval3dRunnerAssembly';

const RunnerAssembly = lazy(() => import('./Approval3dRunnerAssembly'));

const direction = { front: 'вперёд', left: 'влево', right: 'вправо', mixed: 'в разные стороны' };

export function ProductionMeasures({ dimensions, thickness }: {
  dimensions: ProductionReport['dimensions']; thickness?: number;
}) {
  const size = (label: string, value: number) => <label>{label}
    <input readOnly value={mm(value)} title={String(value)} />
  </label>;
  return <div className="production-measures">
    {size('Ширина', dimensions.width)}
    {size('Высота', dimensions.height)}
    {size('Глубина', dimensions.depth)}
    {thickness ? size('Плита корпуса', thickness) : <div>Плита корпуса<strong>Уточнить</strong></div>}
  </div>;
}

function Channels({ kit }: { kit: ProductionSample }) {
  // Одно сечение по оси крепежа. Масштаб каналов и плит общий. Контур самого крепежа здесь неизвестен.
  const scale = Math.min(196 / (kit.thicknessMm + kit.edgeDepthMm), 64 / kit.thicknessMm);
  const plate = scale * kit.thicknessMm, edge = scale * kit.edgeDepthMm;
  const throughDiameter = scale * kit.throughDiameterMm, edgeDiameter = scale * kit.edgeDiameterMm;
  return <svg viewBox="0 0 250 128" role="img" aria-label="Сечение стыка боковины с дном или крышкой по оси крепежа">
    <g stroke="#82684b" strokeWidth="1.2">
      <rect x="14" y="12" width={plate} height={66 + plate / 2} fill="#dfc5a3" />
      <rect x={14 + plate} y={78 - plate / 2} width={220 - plate} height={plate} fill="#f3e5d1" />
    </g>
    <g stroke="#245345" strokeWidth="1.5" fill="#ffffff">
      <rect x="14" y={78 - throughDiameter / 2} width={plate} height={throughDiameter} />
      <rect x={14 + plate} y={78 - edgeDiameter / 2} width={edge} height={edgeDiameter} />
    </g>
    <path d={`M5 78H${24 + plate + edge}`} stroke="#245345" strokeDasharray="5 3" />
    <text x="88" y="26" fontSize="13" fill="#20493e">Боковина</text>
    <path d={`M83 22H${14 + plate / 2}`} fill="none" stroke="#20493e" />
    <text x="124" y="123" fontSize="13" fill="#20493e">Дно или крышка</text>
  </svg>;
}

function Swatches({ colors }: { colors?: string[] }) {
  return colors?.map(color => <span className="production-color" key={color} role="img"
    title={color} aria-label={'Цвет эскиза ' + color} style={{ backgroundColor: color }} />);
}

function Sample({ kit, materials }: { kit: ProductionSample; materials: ProductionReport['materials'] }) {
  const { envelope, offsets } = kit;
  return <section className="production-sample">
    <div><h3>{kit.label}</h3>
      <p>Отступ сзади {mm(offsets.startMm)}, спереди {mm(offsets.endMm)}.</p>
      <p>В боковине сквозной канал Ø{mm(kit.throughDiameterMm)}. В торце Ø{mm(kit.edgeDiameterMm)},
        глубина {mm(kit.edgeDepthMm)}.</p>
      <p>{envelope ? `Головка без сетки. По образцу Ø${mm(envelope.diameterMm)}, выступ ${mm(envelope.projectionMm)},
        заглубление ${mm(envelope.insertionMm)}.` : 'Головка задана 3D-сеткой образца.'}</p>
    </div>
    <Channels kit={kit} />
    <div className="production-materials">
      <p>Материал боковины в образце <strong>{kit.faceMaterial}</strong> <Swatches colors={materials?.face} /></p>
      <p>Материал дна и крышки в образце <strong>{kit.edgeMaterial}</strong> <Swatches colors={materials?.edge} /></p>
      <p>{materials && 'Цвета показаны по эскизу. '}Сверьте тип плит на каждом стыке.</p>
    </div>
  </section>;
}

type Props = { report: ProductionReport; busy: boolean; onDownload: (consent: ProductionConsent) => void; runner?: RunnerAssemblyProps };

function Confirm({ report, busy, onDownload, runner }: Props) {
  const [consent, setConsent] = useState<ProductionConsent>({
    dimensions: false, sample: false, material: false, opening: false,
  });
  if (report.status !== 'review') return null;
  const check = (key: keyof ProductionConsent, label: string) => <label className="engineering-check">
    <input type="checkbox" checked={consent[key]}
      onChange={event => setConsent({ ...consent, [key]: event.currentTarget.checked })} />
    {label}
  </label>;
  const ready = canDownloadProduction(report, consent);
  return <>
    <fieldset disabled={busy || runner?.busy} data-production-consent="">
      <h3>{runner ? 'Подтверждаю для обоих вариантов сборки' : 'Подтверждаю для этой проверочной сборки'}</h3>
      {check('dimensions', 'Сверил габариты с ручками и толщину корпуса.')}
      {!!(report.drawers || report.doors || report.unclassified) &&
        check('opening', report.unclassified ? 'Сверил количество и ход подвижных деталей.' : 'Сверил количество и способ открывания.')}
      {check('sample', 'Выбираю образец «' + report.kit.label + '» с указанными отступами.')}
      {check('material', 'Крепёж применим к материалам всех указанных стыков.')}
    </fieldset>
    <div className="engineering-section">
      {runner && <><h3>Без направляющих, с открыванием ящиков</h3><B3dOpening freeOnly={false} /></>}
      <button type="button" className={runner ? 'button secondary' : 'button primary'} disabled={busy || runner?.busy || !ready}
        onClick={() => onDownload(consent)}>
        {busy ? <><LoaderCircle className="spin" size={17} />Проверяем файл…</>
          : <><Download size={17} aria-hidden="true" />Скачать проверочную сборку B3D</>}
      </button>
    </div>
    {runner && <Suspense fallback={<p role="status">Загружаем форму проверки…</p>}>
      <RunnerAssembly key={ready ? runner.choice.article : ''} {...runner} disabled={busy || !ready} consent={consent} />
    </Suspense>}
  </>;
}

export function ProductionResult(props: Props) {
  const { report } = props;
  const { counts, kit, materials, drawers, doors, drawerDirection, unclassified } = report;
  return <>
    <div role="status" className="engineering-section">
      <h3>{report.status === 'review' ? 'Можно скачать для проверки' : 'Требуется уточнение'}</h3>
      {report.blocking.map((reason, i) => <div key={i} className="engineering-questions">{reason}</div>)}
      <ProductionMeasures dimensions={report.dimensions} thickness={report.carcassThicknessMm} />
      <p>Глубина с ручками. Чтобы изменить замеры, откройте «Параметры» и отправьте правку.</p>
      <div className="production-motion">
        <span>Деталей {report.parts}</span>
        {drawerDirection && <span>Ящиков {drawers}, выдвижение {direction[drawerDirection]}</span>}
        {!!doors && <span>Распашных створок {doors}</span>}
        {!!unclassified?.slides && <span>Линейных движений {unclassified.slides}</span>}
        {!!unclassified?.hinges && <span>Поворотных движений {unclassified.hinges}</span>}
      </div>
      {report.status === 'review' && doors > 0 && <div className="engineering-questions">{doorOpeningWarning}</div>}
      {!props.runner && report.status === 'review' && !!(drawers || doors || unclassified) &&
        <B3dOpening freeOnly={!drawers && !doors} />}
    </div>
    {report.status === 'review' && <dl className="engineering-measures">
      <div><dt>Стыков корпуса</dt><dd>{counts.pairs}</dd></div>
      <div><dt>Установок крепежа</dt><dd>{counts.mounts}</dd></div>
      <div><dt>Определений отверстий на крепеже</dt><dd>{counts.holes}</dd></div>
    </dl>}
    {kit ? <Sample kit={kit} materials={materials} /> : <p>Эталонный крепёж не подобран.</p>}
    <section className="engineering-section">
      <h3>{props.runner ? 'До выпуска в цех проверьте узлы базовой сборки без направляющих' : 'До выпуска в цех'}</h3>
      <ul>{report.outstanding.map((note, i) => <li key={i}>{note}</li>)}
        {!!counts.otherContacts && <li>Осталось проверить другие контакты деталей. Всего {counts.otherContacts}.</li>}
      </ul>
    </section>
    <Confirm {...props} />
  </>;
}
