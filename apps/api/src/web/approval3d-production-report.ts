import type { ProductionReport, ProductionSample } from '../../../../scripts/approval3d/production.js';
import type { AssemblyReport } from './approval3d-assembly.js';
import type { ProductionKit } from './approval3d-production-catalog.js';

export function outstanding({ dimensionsProposed, drawers, doors, unclassified }: ProductionReport) {
  const notes = [
    'Выпуск закрыт. Проверьте соединения и собственные отверстия плит после повторного открытия в БАЗИСе.',
    'Уточните кромки, детали и крепление задника, остальные стыки, фурнитуру и обработку.',
  ];
  if (dimensionsProposed)
    notes.push('Размеры по модели справочные. Сверьте габариты с ручками и толщину корпуса до скачивания.');
  if (drawers) {
    const forms = new Intl.PluralRules('ru').select(drawers);
    const pairs = forms === 'one' ? 'пару' : forms === 'few' ? 'пары' : 'пар';
    notes.push('Ящиков ' + drawers + '. Требуется проверить ' + drawers + ' ' + pairs +
      ' направляющих, зазоры, ход и присадку. В сборке нет направляющих и анимации выдвижения в БАЗИСе.');
  }
  if (doors) notes.push('Распашных створок ' + doors + '. Подберите петли, проверьте их количество, открывание и присадку.');
  if (unclassified)
    notes.push('Назначение отдельных движений не подтверждено. Уточните механизм, ход и крепление подвижных деталей.');
  return notes;
}

// Из исходного файла берём только технические размеры и уже очищенные виды основы плит.
export function describeSample(kit: ProductionKit, assembly: AssemblyReport): ProductionSample | undefined {
  const { id, label, thicknessMm, referenceSha256, offsets, envelope, sample } = kit;
  const found = assembly.samples.find(s => s.ownerUid === sample.ownerUid && s.faceUid === sample.faceUid &&
    s.edgeUid === sample.edgeUid && s.edgeMm === thicknessMm && s.faceMm === thicknessMm);
  if (!found || found.hasMesh === Boolean(envelope) || (!found.hasMesh && !found.acceptsEnvelope)) return;
  const { hasMesh, throughDiameterMm, edgeDiameterMm, edgeDepthMm, secondaryStart, faceMaterial, edgeMaterial } = found;
  return { id, label, thicknessMm, referenceSha256, offsets, ...(envelope && { envelope }), hasMesh,
    throughDiameterMm, edgeDiameterMm, edgeDepthMm, secondaryStart, faceMaterial, edgeMaterial };
}

// Причины сгруппированы без имён, текста схемы и внутренних номеров деталей.
export function assemblyIssue(issues: string[]) {
  const text = issues.join(' ');
  if (/за габарит|головк|габарит сборки/iu.test(text))
    return 'Крепёж выходит за габарит изделия. Сверьте выступ головки и свободное место у боковин.';
  if (/отступ|границ общего/iu.test(text))
    return 'Проверьте отступы крепежа. На каждом стыке нужны две разные точки внутри общего участка плит.';
  if (/ход детал/iu.test(text))
    return 'Проверьте открывание. Не подтверждён свободный ход деталей возле крепежа.';
  if (/толщин/iu.test(text))
    return 'Сверьте толщину обеих плит образца с толщиной корпуса.';
  if (/сетк|объём|диаметр/iu.test(text))
    return 'Сверьте сетку или подтверждённые габариты крепежа в образце.';
  if (/препятств|пересеч|мешает|занят|перекрыва/iu.test(text))
    return 'Возможна помеха крепежу. Сверьте расположение плит, фурнитуры и обеих точек на каждом стыке.';
  return 'Не удалось проверить все установки. Сверьте образец, стыки плит и свободное место под крепёж.';
}
