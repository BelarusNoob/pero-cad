/* Геометрическое ядро: канонические координаты и панельные боксы.
 *
 * Система координат ядра (ТЗ 14.1):
 *   X — вправо по ширине; Y — вверх; Z — от передней плоскости корпуса НАЗАД.
 *   Плоскость Z=0 — передняя плоскость КОРПУСА; фасад может выступать в Z<0.
 *   Единицы — мм; внутри ядра числа с плавающей точкой, хеш квантует в 0.1 мм.
 *
 * Здесь нет сетевых вызовов, LLM и случайных чисел: одинаковый spec + версии
 * правил → одинаковый результат.
 */

export type Vec3 = [number, number, number];

export interface PanelBox {
  /** Семантическая стабильная роль: 'side-l' | 'side-r' | 'bottom' | 'top' | 'shelf#i' | ... */
  id: string;
  name: string;
  materialId: string;
  min: Vec3;
  max: Vec3;
  edges?: { side: 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+'; materialId: string; t: number; w: number }[];
  /** Дырится ли под присадку (для R2; сам fastener строит эмиттер). */
  holes?: { at: Vec3; dir: Vec3; d: number; depth: number }[];
}

export interface ExtrudeBox {
  id: string;
  name: string;
  materialId: string;
  diameter: number;
  /** Ось круглого профиля. */
  axis: 'x' | 'y' | 'z';
  span: { axisMin: number; axisMax: number };
  center: Vec3;
}

export interface ModuleGeometry {
  moduleId: string;
  /** Габарит по факту деталей (совпадает с dimensions после валидации). */
  boundingBox: { min: Vec3; max: Vec3 };
  panels: PanelBox[];
  extrudes: ExtrudeBox[];
  /** Открытые проёмы между деталями (для проверки положительности). */
  openings: { label: string; y0: number; y1: number }[];
  /** Предупреждения ядра (не блокирующие). */
  warnings: string[];
}

export function panelSizeX(p: PanelBox): number {
  return p.max[0] - p.min[0];
}
export function panelSizeY(p: PanelBox): number {
  return p.max[1] - p.min[1];
}
export function panelSizeZ(p: PanelBox): number {
  return p.max[2] - p.min[2];
}

/** Толщина панели: ровно одна ось имеет размер толщины материала. */
export function panelThickness(p: PanelBox, materialT: number): number | null {
  const sx = panelSizeX(p), sy = panelSizeY(p), sz = panelSizeZ(p);
  const tol = 1e-6;
  const thin = (s: number) => Math.abs(s - materialT) < tol;
  const solid = (s: number) => s > tol;
  const candidates = [thin(sx) && solid(sy) && solid(sz), thin(sy) && solid(sx) && solid(sz), thin(sz) && solid(sx) && solid(sy)];
  const n = candidates.filter(Boolean).length;
  return n === 1 ? materialT : null;
}

/** Y-поворот канонической оси: x'=cosθ·x+sinθ·z; y'=y; z'=−sinθ·x+cosθ·z.
 *  Для 90/180/270 используются ТОЧНЫЕ 0/±1, не шумные float. */
export function yawMatrix(thetaDeg: 0 | 90 | 180 | 270): { c: number; s: number } {
  switch (thetaDeg) {
    case 0: return { c: 1, s: 0 };
    case 90: return { c: 0, s: 1 };
    case 180: return { c: -1, s: 0 };
    case 270: return { c: 0, s: -1 };
  }
}

/** Поворот точки Y-матрицей. */
export function rotateY(p: Vec3, m: { c: number; s: number }): Vec3 {
  return [m.c * p[0] + m.s * p[2], p[1], -m.s * p[0] + m.c * p[2]];
}

/** Bounding box по 8 преобразованным вершинам, не по старым min/max. */
export function transformedAabb(min: Vec3, max: Vec3, yaw: 0 | 90 | 180 | 270, translation: Vec3): { min: Vec3; max: Vec3 } {
  const m = yawMatrix(yaw);
  const corners: Vec3[] = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) corners.push(rotateY([x, y, z], m));
  const outMin: Vec3 = [Infinity, Infinity, Infinity];
  const outMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of corners) {
    for (let i = 0; i < 3; i++) {
      if (p[i] < outMin[i]) outMin[i] = p[i];
      if (p[i] > outMax[i]) outMax[i] = p[i];
    }
  }
  return {
    min: [outMin[0] + translation[0], outMin[1] + translation[1], outMin[2] + translation[2]],
    max: [outMax[0] + translation[0], outMax[1] + translation[1], outMax[2] + translation[2]],
  };
}

/** Пересечение двух AABB. */
export function aabbIntersect(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): boolean {
  return a.min[0] < b.max[0] && a.max[0] > b.min[0] && a.min[1] < b.max[1] && a.max[1] > b.min[1] && a.min[2] < b.max[2] && a.max[2] > b.min[2];
}
