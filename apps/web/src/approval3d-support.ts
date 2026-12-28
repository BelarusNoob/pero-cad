import type { DeskSupport, DeskSupportReport, PhotoModel } from './approval3d-api';

const supportNames = {
  panel: 'Опора из плиты', legs: 'Ножки', metal: 'Металлическая рама',
  splayed: 'Наклонные стойки', pedestals: 'Две тумбы', wall: 'Крепление к стене',
};
export const sideNames = { left: 'слева', right: 'справа', both: 'с обеих сторон' };

export function supportChoices(report?: DeskSupportReport) {
  const kinds = Object.keys(supportNames) as DeskSupport['kind'][];
  return kinds.filter(kind => !report || (kind === 'pedestals') === (report.pedestal === 'both'));
}

export function supportLabel(kind: DeskSupport['kind'], side?: DeskSupport['side']) {
  if (kind === 'legs' && side) return side === 'both' ? 'Четыре ножки' : 'Две ножки';
  return supportNames[kind];
}

export function supportText({ kind, side }: DeskSupport) {
  const label = supportLabel(kind, side);
  if (!side || kind === 'pedestals' || (kind === 'legs' && side === 'both')) return label;
  return label + ' ' + sideNames[side];
}

export function changedSupport(value?: DeskSupport, saved?: DeskSupport) {
  return value && (value.kind !== saved?.kind || value.side !== saved.side);
}

// Проверяем решение для сохранённой редакции, независимо от ввода в открытой форме.
export function supportWarning(revision: Pick<PhotoModel['revision'], 'deskSupport' | 'deskSupportBlocked' | 'requirements'>) {
  if (revision.deskSupportBlocked) return 'По этой схеме нельзя проверить опирание столешницы.';
  const { deskSupport: report, requirements } = revision;
  const saved = requirements?.deskSupport;
  if (!report) return saved ? 'Опирание столешницы не удалось проверить.' : '';
  if (report.status !== 'confirmed' || !report.kind || report.kind !== saved?.kind || report.side !== saved.side)
    return `Опирание ${sideNames[report.side]} не подтверждено.`;
  return report.kind === 'wall' ? 'Крепление к стене требует отдельной проверки.' : '';
}
