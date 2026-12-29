import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { AssemblyPair, AssemblySample } from './approval3d-assembly-api';
import { EnvelopeFields } from './Approval3dAssemblyEnvelope';
import { canSelect, type Fields } from './approval3d-assembly-form';

export type { Fields } from './approval3d-assembly-form';
export type PairLabel = { pair: AssemblyPair; name: string; place: string };
// Убираем лишь шум преобразования координат при показе. Расчёт и отступы сохраняют исходную точность.
export function decimal(n: number) {
  const clean = Number(n.toFixed(9));
  return String(Math.abs(n - clean) < 1e-12 ? clean : n).replace('.', ',');
}
export const mm = (n: number) => decimal(n) + ' мм';
export const xyz = ([x, y, z]: number[]) => `X ${decimal(x)}  Y ${decimal(y)}  Z ${decimal(z)}`;

export function assemblyGroups(samples: AssemblySample[]) {
  // FastID однозначен только внутри этого файла. У разных плит и каналов отдельный выбор.
  const groups = new Map<string, AssemblySample[]>();
  for (const s of samples) {
    const key = JSON.stringify([s.fastId, s.faceMm, s.edgeMm, s.throughDiameterMm, s.edgeDiameterMm,
      s.edgeDepthMm, s.secondaryStart, s.hasMesh, s.acceptsEnvelope, s.faceMaterial, s.edgeMaterial]);
    const group = groups.get(key) ?? [];
    group.push(s);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function pairLabels(scene: ApprovalScene, pairs: AssemblyPair[]): PairLabel[] {
  const parts = new Map(scene.parts.map(part => [part.id, part]));
  const bases = new Map<string, number[]>();
  for (const p of pairs) {
    if (p.edgeRole !== 'base') continue;
    const base = parts.get(p.edgeId)!;
    const level = Number((base.center[1] - base.size[1] / 2).toFixed(9));
    bases.set(p.cabinetId, [base.center[0], level, base.center[2]]);
  }
  const levels = [...new Set([...bases.values()].map(point => point[1]))].sort((a, b) => a - b);
  const positions = new Map<string, string>();
  for (const [i, y] of levels.entries()) {
    const row = [...bases.entries()].filter(([, p]) => p[1] === y)
      .sort(([, a], [, b]) => a[0] - b[0] || a[2] - b[2]);
    row.forEach(([id, point], j) => {
      const tier = levels.length > 1 ? `Ярус ${i + 1} из ${levels.length} снизу` : '';
      const cabinet = row.length > 1 ? `Корпус ${j + 1} из ${row.length}` : '';
      const position = bases.size > 1 ? (row.length > 1 ? xyz(point) + ' мм' : 'Низ ' + mm(y)) : '';
      positions.set(id, [tier, cabinet, position].filter(Boolean).join('. '));
    });
  }
  return pairs.map(pair => {
    const side = pair.faceRole === 'left' ? 'Левая боковина' : 'Правая боковина';
    const name = side + (pair.edgeRole === 'base' ? ' и дно' : ' и крышка');
    return { pair, name, place: positions.get(pair.cabinetId) ?? '' };
  });
}

function SampleFacts({ sample: s, thickness }: { sample: AssemblySample; thickness: number }) {
  const material = (value: string) => value === 'Сверьте в БАЗИСе' ? 'материал неизвестен' : value;
  const fromFace = s.secondaryStart === 'face';
  return <>
    {!s.hasMesh && <p className="assembly-note">В образце есть оси сверления. Объём крепежа в файле отсутствует.
      {!s.acceptsEnvelope && ' Схема крепежа без сетки не поддерживается. Выберите другой образец.'}</p>}
    <dl className="assembly-stats">
      <div><dt>Пласть</dt><dd>{mm(s.faceMm)}, {material(s.faceMaterial)}</dd></div>
      <div><dt>Торец</dt><dd>{mm(s.edgeMm)}, {material(s.edgeMaterial)}</dd></div>
      <div><dt>Сквозная ось</dt><dd>Ø {mm(s.throughDiameterMm)}</dd></div>
      <div><dt>В торце</dt><dd>Ø {mm(s.edgeDiameterMm)}, глубина {mm(s.edgeDepthMm)}</dd></div>
    </dl>
    <p>Вторая ось начинается {fromFace ? 'на наружной пласти' : 'на стыке плит'}.
      {fromFace && ' Полная длина ' + mm(s.faceMm + s.edgeDepthMm) + ' с учётом прохода через первую плиту.'}</p>
    {(s.faceMm !== thickness || s.edgeMm !== thickness) && <p className="assembly-note">
      Толщина не совпадает. Для обеих плит нужен образец на {mm(thickness)}.</p>}
  </>;
}

type Props = {
  samples: AssemblySample[]; thickness: number; labels: PairLabel[];
  fields: Fields; change: (patch: Partial<Fields>) => void;
};

export function AssemblyChoices({ samples, thickness, labels, fields, change }: Props) {
  const { sample, pairs, start, end } = fields;
  const groups = assemblyGroups(samples);
  const all = labels.map(label => label.pair);
  const selected = new Set(pairs);
  return <>
    <section className="engineering-section">
      <h3>{samples.length === 1 ? 'Крепление в образце' : 'Выберите крепление в образце'}</h3>
      <div className="assembly-options">
        {groups.map((group, i) => <div key={group[0].ownerUid} className="assembly-sample">
          {groups.length > 1 && <strong>Вариант {i + 1}</strong>}
          <SampleFacts sample={group[0]} thickness={thickness} />
          {samples.length === 1 ? <p>Вход в образце, мм<br />{xyz(group[0].entry)}</p> :
            <div className="assembly-positions" role="group" aria-label={`Вход в образце в миллиметрах, вариант ${i + 1}`}>
              {group.map((s, j) => <label key={s.ownerUid} className="engineering-check">
                <input type="radio" name="assembly-sample" disabled={!canSelect(s, thickness)}
                  checked={s === sample} onChange={() => change({ sample: s })} />
                <span>Место {j + 1} в варианте {i + 1}<small>{xyz(s.entry)} мм</small></span>
              </label>)}
            </div>}
        </div>)}
      </div>
    </section>
    <section className="engineering-section">
      <div className="assembly-toolbar"><h3>Стыки корпуса</h3>
        <button type="button" className="assembly-link" disabled={selected.size === labels.length}
          onClick={() => change({ pairs: all })}>Выбрать все</button>
        <button type="button" className="assembly-link" disabled={!selected.size}
          onClick={() => change({ pairs: [] })}>Снять выбор</button>
      </div>
      <div className="assembly-pairs">
        {labels.map(({ pair, name, place }) => <label key={pair.faceUid + '/' + pair.edgeUid}>
          <input type="checkbox" checked={selected.has(pair)} onChange={event => {
            if (event.target.checked) selected.add(pair);
            else selected.delete(pair);
            change({ pairs: all.filter(p => selected.has(p)) });
          }} />
          <span>{name}<small>{place && place + '. '}Длина {mm(pair.lengthMm)}</small></span>
        </label>)}
      </div>
    </section>
    <section className="engineering-section">
      <div className="engineering-fields">
        <label>Отступ сзади, мм<input type="text" inputMode="decimal" maxLength={64} value={start}
          onChange={event => change({ start: event.target.value })} /></label>
        <label>Отступ спереди, мм<input type="text" inputMode="decimal" maxLength={64} value={end} placeholder="Необязательно"
          onChange={event => change({ end: event.target.value })} /></label>
      </div>
      <p>Отсчёт от краёв общего участка плит. Оставьте второе поле пустым для одной точки на стык.
        С двумя отступами получится по две точки.</p>
    </section>
    {sample?.acceptsEnvelope && canSelect(sample, thickness) && <EnvelopeFields fields={fields} change={change} />}
  </>;
}
