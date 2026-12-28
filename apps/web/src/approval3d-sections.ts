import type { SectionAxis, SectionAxisReport } from '../../../scripts/approval3d/section-axes.mjs';
import type { PhotoModel } from './approval3d-api';

type Revision = PhotoModel['revision'];
const names = { drawers: 'Ящики', doors: 'Створки', open: 'Ниши' };
export const axisKey = ({ kind, row }: SectionAxis) => `${kind}-${row}`;
export const axisGroups = (revision: Revision) => revision.sectionAxes?.filter(report =>
  report.row === Math.min(...report.linkedRows)) ?? [];
export function axisTitle(axis: SectionAxis, rows = [axis.row]) {
  const title = rows.length > 1 ? 'ряды' : axis.kind === 'open' ? 'полоса' : 'ряд';
  return `${names[axis.kind]}, ${title} ${rows.join(', ')}`;
}

export function axisOf(axes: SectionAxis[] | undefined, row: SectionAxis) {
  return axes?.find(axis => axis.kind === row.kind && axis.row === row.row);
}

export function changedAxes(axes: SectionAxis[] = [], saved?: SectionAxis[]) {
  return axes.filter(axis => {
    const old = axisOf(saved, axis);
    return old?.xMm.length !== axis.xMm.length || axis.xMm.some((x, i) => x !== old.xMm[i]);
  });
}

export const axisExact = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumSignificantDigits: 21 }).format;
export const axisRounded = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumFractionDigits: 3 }).format;

// Убираем шум вычитания только в подписи результата обмера модели.
export function axisModelText(x: number) {
  return Math.abs(x - Math.round(x * 1000) / 1000) <= 1e-10 ? axisRounded(x) : axisExact(x);
}

export function parseAxis(raw: string) {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(raw);
  if (!match || raw.length > 32) return;
  const n = Number(raw.replace(',', '.'));
  const fraction = match[2]?.replace(/0+$/, '');
  const whole = match[1].replace(/^0+/, '') || '0';
  if (!(n > 0 && n <= 1_000_000) || axisExact(n) !== (fraction ? `${whole},${fraction}` : whole)) return;
  return n;
}

export function initialAxes(report: SectionAxisReport, draft?: SectionAxis[]) {
  return axisOf(draft, report)?.xMm ?? report.xMm;
}

export function readAxes(data: FormData, revision: Revision, width?: number):
  { axes: SectionAxis[]; error?: never } | { error: { key: string; message: string }; axes?: never } {
  const axes = [...revision.requirements?.sectionAxes ?? []];
  const invalid = (key: string, message: string) => ({ error: { key, message } });
  if (data.get('sectionRevision') !== revision.id) {
    return invalid('width', 'Редакция изменилась. Откройте параметры заново и проверьте разбивку.');
  }
  for (const report of axisGroups(revision)) {
    const key = axisKey(report);
    const check = 'confirm-' + key;
    const selected = data.has(check);
    const base = initialAxes(report, axes);
    const xMm: number[] = [];
    for (const [i, x] of base.entries()) {
      const field = `axis-${key}-${i + 1}`;
      const raw = String(data.get(field) ?? '').trim();
      const value = parseAxis(raw);
      if (!selected) {
        if (value !== x) return invalid(check, 'Подтвердите изменённую разбивку или верните прежние значения.');
        continue;
      }
      const span = width ?? revision.requirements?.width;
      if (span == null) return invalid('width', 'Подтвердите ширину изделия. Введите её в миллиметрах, чтобы задать оси.');
      if (value == null) return invalid(field, 'Введите одно положительное число в мм без потери точности.');
      if (i > 0 && value <= xMm[i - 1]) return invalid(field, 'Каждая следующая координата должна быть больше предыдущей.');
      // При правке ширины положение боковин заново определит сервер по рецепту.
      const fixed = span === revision.scene.size[0];
      const left = fixed ? report.leftMm : 0;
      const right = fixed ? report.rightMm : span;
      if (value <= left || value >= right) return invalid(field, `Укажите число больше ${axisModelText(left)} и меньше ${axisModelText(right)} мм.`);
      xMm.push(value);
    }
    if (selected) {
      for (const row of report.linkedRows) {
        const axis = { row, kind: report.kind, xMm };
        const before = axisOf(axes, axis);
        if (before) axes[axes.indexOf(before)] = axis;
        else axes.push(axis);
      }
    }
  }
  return { axes };
}
