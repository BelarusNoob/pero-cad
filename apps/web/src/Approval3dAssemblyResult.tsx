import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { AssemblyReport, AssemblySelection } from './approval3d-assembly-api';
import { decimal, pairLabels, xyz, type PairLabel } from './Approval3dAssemblyChoices';
import { Approval3dAssemblyMap } from './Approval3dAssemblyMap';
import { EnvelopeResult } from './Approval3dAssemblyEnvelope';
import { B3dOpening } from './Approval3dSketch';

type Props = { scene: ApprovalScene; report: AssemblyReport; selection: AssemblySelection; freeMotionCount?: number };
const title = ({ name, place }: PairLabel) => name + (place ? '. ' + place : '');

function Problems({ report, labels, perPair, scene }: {
  report: AssemblyReport; labels: PairLabel[]; perPair: number; scene: ApprovalScene;
}) {
  const partNames = new Map(scene.parts.map(part => [part.id, part.name]));
  const parts = new Map(report.bounds?.parts.map(p => [p.uid, partNames.get(p.partId)]));
  const indices = new Map(report.placements.map((p, index) => [p.ownerUid, index]));
  function explain(issue: string) {
    const number = /^Стык (\d+)\. /u.exec(issue);
    const owner = /^Крепёж (\d+)\.? /u.exec(issue);
    const index = owner && indices.get(Number(owner[1]));
    const label = number ? labels[Number(number[1]) - 1] : index != null ? labels[Math.floor(index / perPair)] : null;
    const point = index != null && perPair === 2 ? (index % perPair ? ' Спереди.' : ' Сзади.') : '';
    const reason = label ? issue.slice((owner ?? number)![0].length) : issue;
    return (label ? title(label) + '.' + point + ' ' : '') +
      (reason.startsWith('выходит') ? 'Крепёж ' : '') +
      reason.replace(/детали (\d+)/gu, (s, n) => parts.get(Number(n)) ? 'детали «' + parts.get(Number(n)) + '»' : s);
  }
  return <section role="alert" className="assembly-problems">
    <strong>{report.status === 'different' ? 'Найдены расхождения' : 'Проверка неполная'}.
      Замечаний {report.issues.length}</strong>
    <p>Вся выбранная сборка заблокирована. Исправьте данные или измените выбор и повторите расчёт.</p>
    <ul>{report.issues.map((issue, i) => <li key={i}>{explain(issue)}</li>)}</ul>
  </section>;
}

function Materials({ selection }: Pick<Props, 'selection'>) {
  const { sample, pairs } = selection;
  const known = (value: string) => value === 'Сверьте в БАЗИСе' ? 'Материал неизвестен' : value;
  return <section className="engineering-section">
    <h3>Сверьте обе плиты</h3>
    <dl className="assembly-stats">
      <div><dt>Пласть образца</dt><dd>{known(sample.faceMaterial)}</dd></div>
      <div><dt>Торец образца</dt><dd>{known(sample.edgeMaterial)}</dd></div>
      <div><dt>Боковины эскиза</dt><dd>{[...new Set(pairs.map(p => p.faceMaterial))].join(', ')}</dd></div>
      <div><dt>Дно или крышка эскиза</dt><dd>{[...new Set(pairs.map(p => p.edgeMaterial))].join(', ')}</dd></div>
    </dl>
    <p>Цвет эскиза не подтверждает состав плит. Сверьте материал каждой детали и пригодность крепежа в БАЗИСе.</p>
  </section>;
}

export function AssemblyResult({ scene, report, selection, freeMotionCount }: Props) {
  const { pairs, offsets } = selection;
  const labels = pairLabels(scene, report.pairs).filter(({ pair }) => pairs.some(p =>
    p.faceUid === pair.faceUid && p.edgeUid === pair.edgeUid));
  const { bounds, joints, dimensions, placements } = report;
  const perPair = offsets.endMm === undefined ? 1 : 2;
  const review = report.status === 'review';
  return <>
    {review ? <section className="engineering-section">
      <h3>Проверьте расположение крепежа</h3>
      <p>Выбрано стыков {pairs.length} из {report.pairs.length}. Проверено установок {placements.length}.
        Деталей эскиза {report.parts}, движений в B3D {report.motions}.</p>
      {report.motions > 0 && <B3dOpening freeOnly={freeMotionCount === undefined || freeMotionCount === report.motions} />}
    </section> : <Problems report={report} labels={labels} perPair={perPair} scene={scene} />}
    {joints && <p>Других контактов вне проверки {joints.uncheckedContacts.length}. Крепления для них не заданы.</p>}
    <EnvelopeResult report={report} />
    {review && <Approval3dAssemblyMap key={report.planSha256} scene={scene} report={report} />}
    {placements.length > 0 && <details className="assembly-points">
      <summary>Координаты и габариты, мм</summary>
      <p>Эскиз по осям X, Y, Z — {[dimensions.width, dimensions.height, dimensions.depth].map(decimal).join(' × ')} мм.</p>
      {bounds && <p>{report.envelope ? 'Сборка с учётом границ контроля' : 'Сборка с головками'} — {bounds.assembly.max.map((v, i) =>
        decimal(v - bounds.assembly.min[i])).join(' × ')} мм.</p>}
      <p>Мировые точки входа и направления осей. По каждой установке можно сверить точные значения.</p>
      <div className="assembly-table">
        <table>
          <thead><tr><th>Стык</th><th>Вход, мм</th><th>Направление</th></tr></thead>
          <tbody>{placements.map(({ ownerUid, entry }, i) => {
            const check = joints?.placements[i];
            const label = labels[Math.floor(i / perPair)];
            const distance = (i % perPair ? 'Спереди ' : 'Сзади ') +
              String(i % perPair ? offsets.endMm : offsets.startMm).replace('.', ',') + ' мм';
            return <tr key={ownerUid}>
              <th scope="row">{i + 1}. {title(label)}<small>{distance}</small></th>
              <td><details><summary>{xyz(entry)}</summary>{entry.map((v, k) =>
                <div key={k}>{'XYZ'[k]} {String(v).replace('.', ',')}</div>)}</details></td>
              <td>{check?.status === 'matched' ? xyz(check.measurement.direction) : 'Не подтверждено'}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </details>}
    {review && <>
      <Materials selection={selection} />
      {report.envelope && <details className="assembly-points">
        <summary>Сверить отпечатки SHA-256</summary>
        <p>Образец<br /><code>{report.referenceSha256}</code></p>
        <p>План креплений<br /><code>{report.planSha256}</code></p>
        <p>Проверочная сборка<br /><code>{report.candidateSha256}</code></p>
      </details>}
      <p className="assembly-note">Проверены расчётные оси. Присадка, монтажные связи и работа механизмов требуют
        проверки в БАЗИСе. Выпуск в цех заблокирован.</p>
    </>}
  </>;
}
