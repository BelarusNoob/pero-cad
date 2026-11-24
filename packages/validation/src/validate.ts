/* ValidationService: проверки перед компиляцией (ТЗ 14.4).
 *  - положительность размеров; материал/толщина из каталога;
 *  - внутренняя ширина > 0; полки/перегородки помещаются;
 *  - проёмы/зазоры неотрицательны; детали не выходят за допустимый объём;
 *  - пересечения AABB только для разрешённых пар (соединения панелей);
 *  - protected volumes не пересекаются деталями.
 * Возвращает список issues с JSON-path — их получает LLM на исправление.
 */

import type { FurnitureSpec, FurnitureModule } from '@bazis/domain';
import type { CatalogRevision } from '@bazis/catalogs';
import { buildModuleGeometry } from '@bazis/geometry';
import { aabbIntersect, type Vec3 } from '@bazis/geometry';
import { type ValidationIssue, issue } from '@bazis/contracts';

/** Разрешённые пересечения: панель, чья тонкая ось лежит ВНУТРИ другой. */
function joinOverlap(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): boolean {
  let thinIn = -1;
  for (let i = 0; i < 3; i++) {
    const d = b.max[i] - b.min[i];
    if (d > 0 && a.min[i] <= b.min[i] + 1e-6 && a.max[i] >= b.max[i] - 1e-6) {
      // b тонкая вдоль i и охватывается a
    }
  }
  return thinIn >= 0;
}

const PANEL_JOIN_TOL = 1e-6;

/** Соединение панелей допустимо, если пересечение тонкое (в плоскости). */
function isPanelJoin(a: { min: Vec3; max: Vec3; id: string }, b: { min: Vec3; max: Vec3; id: string }): boolean {
  let thinAxis = -1;
  for (let i = 0; i < 3; i++) {
    const overlap = Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i]);
    const aThin = a.max[i] - a.min[i] <= 20 + PANEL_JOIN_TOL; // толщина панели
    if (overlap > 0 && aThin) thinAxis = i;
  }
  return thinAxis >= 0;
}

export function validateModule(m: FurnitureModule, cat: CatalogRevision): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const at = (s: string) => `modules[id=${m.id}].${s}`;

  if (m.dimensions.widthMm <= 0) issues.push(issue(at('dimensions.widthMm'), 'RANGE', 'ширина должна быть > 0'));
  if (m.dimensions.heightMm <= 0) issues.push(issue(at('dimensions.heightMm'), 'RANGE', 'высота должна быть > 0'));
  if (m.dimensions.depthMm <= 0) issues.push(issue(at('dimensions.depthMm'), 'RANGE', 'глубина должна быть > 0'));

  const carcassMat = cat.materials[m.carcass.materialId];
  if (!carcassMat) issues.push(issue(at('carcass.materialId'), 'CATALOG_MISSING', `материал ${m.carcass.materialId} отсутствует в каталоге`));
  else if (carcassMat.thicknessMm !== m.carcass.thicknessMm) {
    issues.push(issue(at('carcass.thicknessMm'), 'RANGE', `толщина ${m.carcass.thicknessMm} не совпадает с каталогом (${carcassMat.thicknessMm})`));
  }

  const innerW = m.dimensions.widthMm - 2 * m.carcass.thicknessMm;
  if (m.template === 'cabinet' && innerW <= 0) {
    issues.push(issue(at('dimensions.widthMm'), 'GEOMETRY_INVALID', 'внутренняя ширина неположительна'));
  }

  // Сборка геометрии через ядро (бросает при невозможной конструкции).
  const thicknessOf = (id: string) => {
    const mm = cat.materials[id];
    if (!mm) throw new Error(`материал ${id} отсутствует`);
    return mm.thicknessMm;
  };
  let geo;
  try {
    geo = buildModuleGeometry(m, { materials: cat.materials, thicknessOf });
  } catch (e) {
    issues.push(issue(at(''), 'GEOMETRY_INVALID', (e as Error).message));
    return issues;
  }

  // Полки: положительные проёмы.
  const shelves = geo.panels.filter((p) => p.id.includes('/shelf#'));
  const ys = shelves.map((s) => s.min[1]).sort((a, b) => a - b);
  const tBottom = m.carcass.thicknessMm;
  let prev = tBottom;
  for (const y of ys) {
    if (y - prev < -PANEL_JOIN_TOL) {
      issues.push(issue(at('shelves'), 'GEOMETRY_INVALID', 'полки идут не по возрастанию/пересекают дно'));
    }
    prev = y + m.carcass.thicknessMm;
  }
  const topGap = m.dimensions.heightMm - tBottom - ys.length * m.carcass.thicknessMm - (ys.length ? ys[ys.length - 1] : tBottom);
  if (ys.length && topGap < -PANEL_JOIN_TOL) {
    issues.push(issue(at('shelves'), 'GEOMETRY_INVALID', 'полки не помещаются по высоте'));
  }

  // Ящики: только с подтверждённым runnerProfile.
  for (const d of m.drawers ?? []) {
    const r = cat.runners[d.runnerProfileId];
    if (!r) issues.push(issue(at('drawers'), 'CATALOG_MISSING', `профиль направляющих ${d.runnerProfileId} отсутствует`));
    else if (!r.verified) issues.push(issue(at('drawers'), 'CATALOG_MISSING', `профиль направляющих ${d.runnerProfileId} не проверен`));
  }
  // Фасады: профиль обязателен для не-none.
  if (m.facade && m.facade.mode !== 'none') {
    const f = cat.facades[m.facade.profileId ?? ''];
    if (!f) issues.push(issue(at('facade.profileId'), 'CATALOG_MISSING', 'профиль фасада отсутствует или не указан'));
    else if (!f.verified) issues.push(issue(at('facade.profileId'), 'CATALOG_MISSING', 'профиль фасада не проверен'));
    if ((m.facade.count ?? 0) <= 0) issues.push(issue(at('facade.count'), 'RANGE', 'количество фасадов должно быть > 0'));
    if (!m.facade.materialId) issues.push(issue(at('facade.materialId'), 'REQUIRED', 'материал фасада обязателен'));
  }

  // Bounding box совпадает с dimensions (с точностью 0.1).
  const bb = geo.boundingBox;
  const bbW = bb.max[0] - bb.min[0], bbH = bb.max[1] - bb.min[1], bbD = bb.max[2] - bb.min[2];
  const tol = 0.1 + PANEL_JOIN_TOL;
  if (m.template === 'panel-set') {
    if (Math.abs(bbW - m.dimensions.widthMm) > tol || Math.abs(bbH - m.dimensions.heightMm) > tol || Math.abs(bbD - m.dimensions.depthMm) > tol) {
      issues.push(issue(at('dimensions'), 'GEOMETRY_INVALID',
        `габарит деталей ${bbW.toFixed(1)}×${bbH.toFixed(1)}×${bbD.toFixed(1)} не совпадает с dimensions`));
    }
  }

  // Защищённые объёмы: ни одна панель не пересекает.
  for (const pv of m.protectedVolumes ?? []) {
    const zone = { min: pv.min as Vec3, max: pv.max as Vec3 };
    for (const p of geo.panels) {
      if (aabbIntersect({ min: p.min, max: p.max }, zone)) {
        issues.push(issue(at(`protectedVolumes/${pv.id}`), 'GEOMETRY_INVALID', `панель ${p.id} попадает в защищённый объём «${pv.label}»`));
      }
    }
  }

  // Пересечения панелей вне разрешённых соединений.
  for (let i = 0; i < geo.panels.length; i++) {
    for (let j = i + 1; j < geo.panels.length; j++) {
      const a = geo.panels[i], b = geo.panels[j];
      if (!aabbIntersect({ min: a.min, max: a.max }, { min: b.min, max: b.max })) continue;
      const join = isPanelJoin(a, b) || isPanelJoin(b, a);
      if (!join && !joinOverlap(a, b)) {
        issues.push(issue(at(''), 'GEOMETRY_INVALID', `недопустимое пересечение панелей ${a.id} и ${b.id}`));
      }
    }
  }
  return issues;
}

export function validateSpec(spec: FurnitureSpec, cat: CatalogRevision): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const ids = new Set<string>();
  for (const m of spec.modules) {
    if (ids.has(m.id as string)) out.push(issue('modules', 'AMBIGUOUS_PLAN', `дублирующийся moduleId ${m.id}`));
    ids.add(m.id as string);
    out.push(...validateModule(m, cat));
  }
  return out;
}
