import { drawerBoxSchema, type DrawerBox } from '../../../scripts/approval3d/drawer-box.mjs';
import type { PhotoModel } from './approval3d-api';
import { axisExact as format, parseAxis as parseMeasure } from './approval3d-sections';

export const boxFields = [
  ['wallMm', 'drawerWallMm', 'Толщина стенок'],
  ['bottomMm', 'drawerBottomMm', 'Толщина дна'],
  ['riseMm', 'drawerRiseMm', 'Подъём дна'],
  ['gapMm', 'drawerGapMm', 'Зазор с каждой стороны'],
  ['depthMm', 'drawerDepthMm', 'Глубина короба'],
  ['travelMm', 'drawerTravelMm', 'Ход ящика'],
  ['heightMm', 'drawerHeightMm', 'Высота боковины'],
] as const;

export function changedBox(box: DrawerBox, saved?: DrawerBox) {
  return box.bottom !== saved?.bottom || boxFields.some(([key]) => box[key] !== saved[key]);
}

export function boxSummary(box: DrawerBox) {
  const inset = box.bottom === 'insetRear';
  return [
    `стенки ${format(box.wallMm)} мм`,
    `дно ${inset ? 'вкладное' : 'накладное'} ${format(box.bottomMm)} мм`,
    ...(inset ? [`подъём дна ${format(box.riseMm)} мм`] : []),
    `зазор сбоку ${format(box.gapMm)} мм`,
    `глубина короба ${format(box.depthMm)} мм`,
    `ход ${format(box.travelMm)} мм`,
    box.heightMm == null ? 'высота по проёму' : `высота боковины ${format(box.heightMm)} мм`,
  ].join(', ');
}

export function readDrawerBox(data: FormData, revision?: PhotoModel['revision']):
  { box: DrawerBox; error?: never } | { error: { key: string; message: string }; box?: never } {
  const invalid = (key: string, message: string) => ({ error: { key, message } });
  if (!revision?.canEditDrawerBox || data.get('drawerBoxRevision') !== revision.id) {
    return invalid('drawerBoxEnabled', 'Откройте параметры выбранной редакции заново и проверьте короба ящиков.');
  }
  const bottom = data.get('drawerBoxBottom');
  if (bottom !== 'overlay' && bottom !== 'insetRear') return invalid('drawerBoxBottom', 'Выберите вид дна.');
  const box: DrawerBox = { bottom, wallMm: 0, bottomMm: 0, gapMm: 0, depthMm: 0, travelMm: 0, riseMm: 0 };
  for (const [key, name] of boxFields) {
    const raw = String(data.get(name) ?? '').trim();
    if (key === 'heightMm' && !raw) continue;
    if (key === 'riseMm' && bottom === 'overlay') {
      if (raw && !/^0+([.,]0+)?$/.test(raw)) return invalid('drawerBoxBottom', 'У накладного дна нет подъёма.');
      continue;
    }
    const value = parseMeasure(raw);
    if (!value) return invalid(name, 'Укажите положительный размер в мм без округления.');
    box[key] = value;
  }
  const result = drawerBoxSchema.safeParse(box);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = boxFields.find(([key]) => key === issue.path[0]);
    return invalid(field?.[1] ?? 'drawerBoxBottom',
      issue.code === 'custom' ? issue.message : 'Проверьте размер в миллиметрах.');
  }
  return { box: result.data };
}
