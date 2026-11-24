/* Расчёт cabinet-шаблона в канонических координатах модуля.
 *
 * Правила ТЗ 14.2 + уточнений:
 *  - верх/низ ВСЕГДА между полноразмерными боковинами (v1);
 *  - carcassDepth = overallDepth − F − B, где F — выступ фасада, B — накладной
 *    спинки; фасадный frontGap в F не учитывается дважды;
 *  - полки even: clear=(Hin−Σt)/(n+1); нижняя координата полки i:
 *      bottomT + i·clear + (i−1)·t
 *    при одинаковой толщине t формула ТЗ; при разных материалах — по сумме
 *    толщин; координаты не округляются пошагово — только итог.
 */

import type { FurnitureModule, ShelvesSpec } from '@bazis/domain';
import type { MaterialRecord } from '@bazis/catalogs';
import {
  type ModuleGeometry,
  type PanelBox,
  type Vec3,
} from './kernel.js';

export interface BuildContext {
  /** Снимок каталога материалов. */
  materials: Record<string, MaterialRecord>;
  /** Толщина материала по ID (из каталога). */
  thicknessOf: (materialId: string) => number;
}

/** Выступ фасада перед плоскостью Z=0 (отрицательный Z). */
export function frontProtrusion(module: FurnitureModule): number {
  const f = module.facade;
  if (!f || f.mode === 'none') return 0;
  // overlay: фасад лежит ПЕРЕД корпусом; его толщина задаёт профиль.
  return 0 - (f.mode === 'overlay' ? 0 : 0); // вычисляется профилем ниже
}

/** CarcassDepth из полного габарита. */
export function carcassDepthOf(module: FurnitureModule, ctx: BuildContext): number {
  let f = 0;
  if (module.facade && module.facade.mode !== 'none') {
    // Толщину фасада берём из материала фасада.
    const facadeT = module.facade.materialId ? ctx.thicknessOf(module.facade.materialId) : 0;
    f = module.facade.mode === 'overlay' ? facadeT : 0; // inset не выступает
  }
  const b = module.back.mode === 'overlay' ? module.back.thicknessMm : 0;
  return roundTenth(module.dimensions.depthMm - f - b);
}

/** Округление на границе вывода: 0,1 мм, единое правило. */
export function roundTenth(v: number): number {
  const r = Math.round(v * 10) / 10;
  return r === 0 ? 0 : r;
}

/** Раскладка полок: координаты нижних поверхностей. */
export function shelfBottoms(module: FurnitureModule, ctx: BuildContext): number[] {
  const s: ShelvesSpec | undefined = module.shelves;
  if (!s || s.count === 0) return [];
  const t = s.materialId ? ctx.thicknessOf(s.materialId) : module.carcass.thicknessMm;
  const topT = module.carcass.thicknessMm; // верх/низ той же толщины (v1: carcass)
  const Hin = module.dimensions.heightMm - 2 * module.carcass.thicknessMm; // между верхом и низом
  if (s.layout === 'explicit') {
    if (s.bottomsMm.length !== s.count) throw new Error('explicit: bottomsMm.length != count');
    return s.bottomsMm.slice();
  }
  // even: формула ТЗ с учётом суммарной толщины (v1 — все полки одинаковы)
  const n = s.count;
  const clear = (Hin - n * t) / (n + 1);
  const bottoms: number[] = [];
  let y = module.carcass.thicknessMm; // нижняя граница: верх дна
  void topT;
  for (let i = 1; i <= n; i++) {
    y += clear;
    bottoms.push(y);
    y += t;
  }
  return bottoms;
}

/** Полный расчёт модуля template=cabinet. */
export function buildCabinet(module: FurnitureModule, ctx: BuildContext): ModuleGeometry {
  const W = module.dimensions.widthMm;
  const H = module.dimensions.heightMm;
  const D = carcassDepthOf(module, ctx);
  const t = module.carcass.thicknessMm;
  const mat = module.carcass.materialId;
  const warnings: string[] = [];

  if (W <= 0 || H <= 0 || module.dimensions.depthMm <= 0) {
    throw new Error('габариты модуля должны быть положительными');
  }
  if (t <= 0) throw new Error('толщина корпуса должна быть положительной');
  if (D <= 0) throw new Error('carcassDepth неположительна: проверьте глубину/фасад/спинку');

  const panels: PanelBox[] = [];
  const sideT = t;

  // Боковины — полноразмерные по высоте, от Z=0 назад.
  panels.push({
    id: `${module.id}/side-l`, name: `${module.name} боковина левая`, materialId: mat,
    min: [0, 0, 0], max: [sideT, H, D],
  });
  panels.push({
    id: `${module.id}/side-r`, name: `${module.name} боковина правая`, materialId: mat,
    min: [W - sideT, 0, 0], max: [W, H, D],
  });
  // Верх и низ — между боковинами.
  panels.push({
    id: `${module.id}/bottom`, name: `${module.name} дно`, materialId: mat,
    min: [sideT, 0, 0], max: [W - sideT, t, D],
  });
  panels.push({
    id: `${module.id}/top`, name: `${module.name} верх`, materialId: mat,
    min: [sideT, H - t, 0], max: [W - sideT, H, D],
  });

  // Полки.
  const shelfT = module.shelves?.materialId ? ctx.thicknessOf(module.shelves.materialId) : t;
  const shelfMat = module.shelves?.materialId ?? mat;
  const frontRecess = module.shelves?.frontRecessMm ?? 0;
  const bottoms = shelfBottoms(module, ctx);
  bottoms.forEach((y, i) => {
    panels.push({
      id: `${module.id}/shelf#${i + 1}`, name: `${module.name} полка ${i + 1}`, materialId: shelfMat,
      min: [sideT, y, frontRecess], max: [W - sideT, y + shelfT, D],
    });
  });

  // Перегородки.
  for (const p of module.partitions ?? []) {
    const pt = p.materialId ? ctx.thicknessOf(p.materialId) : t;
    const pmat = p.materialId ?? mat;
    panels.push({
      id: `${module.id}/partition/${p.id}`, name: `${module.name} перегородка ${p.id}`, materialId: pmat,
      min: [p.xMm, p.yStartMm, p.zStartMm], max: [p.xMm + pt, p.yEndMm, p.zEndMm],
    });
  }

  // Задняя стенка: overlay — СЗАДИ за задней плоскостью корпуса.
  if (module.back.mode !== 'none' && module.back.thicknessMm > 0) {
    const bMat = module.back.materialId ?? mat;
    let z0: number, z1: number;
    if (module.back.mode === 'overlay') {
      z0 = D + (module.back.recessMm > 0 ? module.back.recessMm : 0);
      z1 = z0 + module.back.thicknessMm;
    } else {
      // inset: внутри корпуса, у задней плоскости
      z1 = D - module.back.recessMm;
      z0 = z1 - module.back.thicknessMm;
    }
    panels.push({
      id: `${module.id}/back`, name: `${module.name} задняя стенка`, materialId: bMat,
      min: [0, 0, z0], max: [W, H, z1],
    });
  }

  // Фасады (overlay): перед Z=0, зазоры профиля применяет compiler этапа фасадов;
  // здесь — расчётный прямоугольник cover.
  const openings: { label: string; y0: number; y1: number }[] = [];
  openings.push({ label: 'front', y0: t, y1: H - t });

  // Пользовательские панели/штанги/защищённые объёмы добавляет компилятор этапа R2
  // (та же каноническая система), здесь только корпус+полки+спинка.

  // Bounding box по факту деталей.
  const bbMin: Vec3 = [Infinity, Infinity, Infinity];
  const bbMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of panels) {
    for (let i = 0; i < 3; i++) {
      if (p.min[i] < bbMin[i]) bbMin[i] = p.min[i];
      if (p.max[i] > bbMax[i]) bbMax[i] = p.max[i];
    }
  }
  return { moduleId: module.id, boundingBox: { min: bbMin, max: bbMax }, panels, extrudes: [], openings, warnings };
}
