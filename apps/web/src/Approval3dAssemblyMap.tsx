import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';
import { useState } from 'react';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { AssemblyReport } from './approval3d-assembly-api';
import { mm as formatted, pairLabels } from './Approval3dAssemblyChoices';
import { jointView, projectPair, type JointView } from './approval3d-assembly-map';

type Props = { scene: ApprovalScene; report: AssemblyReport };
const colors = ['#f5e8cd', '#ceb693', '#dfcba9', '#d2e8e1', '#86aea5', '#b0d2c9'];
const exact = (n: number) => String(n).replace('.', ',') + ' мм';
const mm = (n: number) => formatted(n) === exact(n) ? exact(n) : '≈ ' + formatted(n);

function PreciseValues({ view }: { view: JointView }) {
  const { face, edge } = view.measurement;
  const measurements = {
    'Сзади': view.rear, 'Спереди': view.front, 'Диаметр в боковине': face.diameterMm,
    'Проход в боковине': face.depthMm, 'Диаметр в торце': edge.diameterMm, 'Участок в торце': edge.depthMm,
    'Вторая ось': view.secondLength, 'До края плиты': view.remaining,
  };
  const changed = Object.entries(measurements).filter(([, n]) => exact(n) !== formatted(n));
  if (!changed.length) return null;
  return <details>
    <summary>Без округления</summary>
    {changed.map(([name, value]) => <p key={name}>{name} {exact(value)}</p>)}
  </details>;
}

function Pair({ view, index, select }: { view: JointView; index: number; select: (i: number) => void }) {
  const [zoom, setZoom] = useState(false);
  const { width, height, marks, faces, finish, seam } = projectPair(view, zoom);
  const active = marks.find(m => m.index === index)!;
  const forward = view.sign > 0;
  return <div className="axis-pair">
    <div className="axis-caption">
      <strong>Вид {forward ? 'слева' : 'справа'}</strong>
      <button type="button" className="button" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        {zoom ? <ZoomOut size={15}/> : <ZoomIn size={15}/>}{zoom ? 'Весь стык' : 'Приблизить'}
      </button>
    </div>
    <div className="axis-plot">
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        {faces.map((points, i) => <polygon key={i} points={points} fill={colors[i]} stroke="#5d736f" strokeWidth=".8"/>)}
        <line x1={active.x} y1={active.y} x2={finish.x} y2={finish.y} stroke="#932f0f" strokeWidth="2"/>
        <circle cx={seam.x} cy={seam.y} r="2" fill="#932f0f"/>
        <circle cx={finish.x} cy={finish.y} r="2.6" fill="#932f0f"/>
      </svg>
      {marks.map(m => {
        if (m.x < 0 || m.x > width || m.y < 0 || m.y > height) return null;
        const label = 'Крепление ' + (m.index + 1) + '. Сзади ' + mm(m.rear);
        return <button type="button" className="axis-point" key={m.index} onClick={() => select(m.index)}
          aria-pressed={index === m.index} title={label} aria-label={label}
          style={{ left: 100 * m.x / width + '%', top: 100 * m.y / height + '%' }}>{m.index + 1}</button>;
      })}
    </div>
    <div className="axis-caption">
      <span>{forward ? 'Сзади ' + mm(view.rear) : 'Спереди ' + mm(view.front)}</span>
      <span>{forward ? 'Спереди ' + mm(view.front) : 'Сзади ' + mm(view.rear)}</span>
    </div>
  </div>;
}

function Section({ view }: { view: JointView }) {
  const { face, edge, secondaryStart } = view.measurement;
  const nested = secondaryStart === 'face';
  const { outline } = view;
  const scale = outline ? Math.min(228 / (outline.to - outline.from),
    54 / Math.max(-outline.top, outline.bottom, edge.thicknessMm / 2)) :
    Math.min(228 / (face.depthMm + edge.depthMm), 86 / edge.thicknessMm);
  const outside = -(outline?.from ?? 0) * scale;
  const seam = face.depthMm * scale, end = seam + edge.depthMm * scale;
  const radius = face.diameterMm * scale / 2, inner = edge.diameterMm * scale / 2;
  const sideHeight = view.side.size[1] * scale, shelfHeight = edge.thicknessMm * scale;
  const edgeName = view.pair.edgeRole === 'base' ? 'Дно' : 'Крышка';
  return <div className="axis-section">
    <strong>Разрез по оси спереди</strong>
    <svg viewBox="0 -64 300 128" role="img" aria-label={'Вход ' + (view.sign === 1 ? 'слева' : 'справа') +
      (nested ? '. Обе оси от наружной пласти' : '. Вторая ось от стыка')}>
      <g transform={view.sign === 1 ? `translate(${32 + outside} 0)` : `translate(${268 - outside} 0) scale(-1 1)`}>
        <g stroke="#5d736f">
          <rect y={view.sideY * scale - sideHeight / 2} width={seam} height={sideHeight} fill={colors[5]}/>
          <rect x={seam} y={-shelfHeight / 2} width={view.shelf.size[0] * scale}
            height={shelfHeight} fill={colors[0]}/>
        </g>
        <path d={`M0,${-radius} H${seam} V${-inner} H${end} V${inner} H${seam} V${radius} H0`}
          fill="#fff" stroke="#154d42" strokeWidth="1.8"/>
        {nested && <path d={`M0,${-inner} H${seam} M0,${inner} H${seam}`}
          fill="none" stroke="#154d42" strokeDasharray="3 3"/>}
        <path d={`M${seam},${-radius} V${radius} M0,0 H${end}`} stroke="#526962" strokeDasharray="4 3"/>
        {outline && <rect x={-outside} y={outline.top * scale}
          width={(outline.to - outline.from) * scale} height={(outline.bottom - outline.top) * scale}
          stroke="#932f0f" fill="none" strokeWidth="2" strokeDasharray="7 3" />}
        <path transform={`translate(${-outside} 0)`} d="M-27 0 H-4 M-13 -6 L-4 0 L-13 6" fill="none" stroke="#b53a11" strokeWidth="3"/>
        <circle cx={end} cy="0" r="3" fill="#b53a11"/>
      </g>
    </svg>
    {outline && <div className="assembly-outline">Граница контроля показана пунктиром вокруг каналов</div>}
    <div className="axis-measure">Боковина Ø {mm(face.diameterMm)}, проход {mm(face.depthMm)}</div>
    <div className="axis-measure">{edgeName} Ø {mm(edge.diameterMm)}, в торце {mm(edge.depthMm)}</div>
    <p>Вторая ось от {nested ? 'наружной пласти' : 'стыка'} на {mm(view.secondLength)}.
      {' '}До края плиты по оси {mm(view.remaining)}.</p>
  </div>;
}

export function Approval3dAssemblyMap({ scene, report }: Props) {
  const [index, select] = useState(0);
  const view = jointView(scene, report, index);
  if (!view) return <p>Не удалось построить разрез. Сверьте координаты в отчёте.</p>;
  const labels = pairLabels(scene, report.pairs);
  const choices = report.placements.map(p => labels.find(({ pair }) =>
    pair.faceUid === p.faceUid && pair.edgeUid === p.edgeUid)!);
  const total = choices.length;
  const { name, place } = choices[index];
  return <section className="axis-map" aria-label="Расчётные оси креплений">
    <div className="axis-caption">
      <strong>Расчётные оси</strong>
      <div className="axis-nav">
        <button type="button" aria-label="Предыдущее крепление" title="Предыдущее крепление"
          disabled={total < 2} onClick={() => select((index + total - 1) % total)}><ChevronLeft size={18}/></button>
        <select aria-label="Крепление" value={index} onChange={e => select(Number(e.target.value))}>
          {choices.map((item, i) => <option key={i} value={i}
            title={item.name + ' ' + item.place}>{i + 1} из {total}</option>)}
        </select>
        <button type="button" aria-label="Следующее крепление" title="Следующее крепление"
          disabled={total < 2} onClick={() => select((index + 1) % total)}><ChevronRight size={18}/></button>
      </div>
    </div>
    <div aria-live="polite" aria-atomic="true">
      <strong>{name}</strong>{place && <p>{place}</p>}
    </div>
    <div className="axis-views">
      <Pair view={view} index={index} select={select}/>
      <Section view={view}/>
    </div>
    <PreciseValues view={view}/>
  </section>;
}
