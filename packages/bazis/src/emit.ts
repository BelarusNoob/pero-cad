/* PlanCompiler: ModuleGeometry → команды протокола v5.
 *
 * Ключевые правила (ТЗ 12):
 *  - `ref` — индекс СОЗДАННОГО объекта в made[]: panel/blockBegin/assembly/
 *    extrude создают ref; butt/fastener/prop/deleteTop — нет.
 *  - material ставится перед первой панелью и при смене.
 *  - каждый модуль — ОТДЕЛЬНЫЙ верхнеуровневый blockBegin/blockEnd, чтобы
 *    replaceModule = deleteTop(его root) + сборка заново, не трогая соседей.
 *  - плоскость панели выбирается по тонкой оси КАНОНИЧЕСКОЙ геометрии;
 *    отображение канонических осей в native — задача coordinate profile.
 */

import type { V5Cmd, V5Plane } from '@bazis/contracts';
import type { ModuleGeometry, PanelBox } from '@bazis/geometry';
import type { MaterialRecord } from '@bazis/catalogs';

/** Выделение ref'ов: индексы созданных объектов внутри ОДНОГО job. */
export class RefAllocator {
  private next = 0;
  alloc(): number {
    return this.next++;
  }
  get count(): number {
    return this.next;
  }
}

export interface CoordinateProfile {
  id: string;
  /** Каноническая тонкая ось → native вызов. Строится калибровкой; до неё identity. */
  planeFor: (p: PanelBox) => V5Plane;
  /** Канонические координаты панели → native аргументы Add*Panel. */
  panelArgs: (p: PanelBox) => { a1: number; b1: number; a2: number; b2: number; pos: number };
}

/** Identity-профиль (НЕЗАКАЛИБРОВАННЫЙ): тонкая X → vert, тонкая Y → horiz,
 *  тонкая Z → front. Заменяется результатом CalibrationAdapter на реальном
 *  БАЗИС; до калибровки emitter не считается проверенным (capabilities.md). */
export const identityProfile: CoordinateProfile = {
  id: 'identity-unverified',
  planeFor: (p) => {
    const sx = p.max[0] - p.min[0], sy = p.max[1] - p.min[1], sz = p.max[2] - p.min[2];
    if (sx <= sy && sx <= sz) return 'vert';
    if (sy <= sx && sy <= sz) return 'horiz';
    return 'front';
  },
  panelArgs: (p) => {
    const sx = p.max[0] - p.min[0], sy = p.max[1] - p.min[1], sz = p.max[2] - p.min[2];
    if (sx <= sy && sx <= sz) {
      return { a1: p.min[1], b1: p.min[2], a2: p.max[1], b2: p.max[2], pos: p.min[0] };
    }
    if (sy <= sx && sy <= sz) {
      return { a1: p.min[0], b1: p.min[2], a2: p.max[0], b2: p.max[2], pos: p.min[1] };
    }
    return { a1: p.min[0], b1: p.min[1], a2: p.max[0], b2: p.max[1], pos: p.min[2] };
  },
};

export interface EmitOptions {
  profile: CoordinateProfile;
  materials: Record<string, MaterialRecord>;
  /** Крепёж модуля: вызывается после панелей/штанг, ДО blockEnd —
   *  объекты попадают внутрь управляемого root и удаляются вместе с ним. */
  buildFasteners?: (ctx: { geo: ModuleGeometry; refs: Map<string, number> }) => V5Cmd[];
}

/** Компилирует модуль в команды. alloc — ОБЩИЙ на job: blockBegin получает
 *  ref первым, панели следом; возвращённый rootRef корректен для prop. */
export function emitModule(geo: ModuleGeometry, rootName: string, rootProps: Record<string, string>, opts: EmitOptions, alloc: RefAllocator): {
  cmds: V5Cmd[];
  rootRef: number;
  refs: Map<string, number>;
} {
  const { profile, materials } = opts;
  const cmds: V5Cmd[] = [];
  const refs = new Map<string, number>();

  const rootRef = alloc.alloc();
  cmds.push({ c: 'blockBegin', name: rootName });

  let currentMaterial: string | null = null;
  for (const p of [...geo.panels].sort((a, b) => a.id.localeCompare(b.id))) {
    const mat = materials[p.materialId];
    if (!mat) throw new Error(`материал ${p.materialId} панели ${p.id} отсутствует в каталоге`);
    if (mat.id !== currentMaterial) {
      cmds.push({ c: 'material', name: mat.nativeName, t: mat.thicknessMm });
      currentMaterial = mat.id;
    }
    const ref = alloc.alloc();
    refs.set(p.id, ref);
    cmds.push({
      c: 'panel', plane: profile.planeFor(p), name: p.name, ...profile.panelArgs(p),
    });
    for (const e of p.edges ?? []) {
      cmds.push({ c: 'butt', panel: ref, side: e.side, material: e.materialId, t: e.t, w: e.w, clip: true });
    }
  }

  for (const r of geo.extrudes) {
    const mat = materials[r.materialId];
    if (!mat) throw new Error(`материал штанги ${r.materialId} отсутствует`);
    if (mat.id !== currentMaterial) {
      cmds.push({ c: 'material', name: mat.nativeName, t: mat.thicknessMm });
      currentMaterial = mat.id;
    }
    const _ref = alloc.alloc();
    const c = r.center;
    let at: [number, number, number];
    let orientZ: [number, number, number];
    const orientY: [number, number, number] = [0, 1, 0];
    const len = r.span.axisMax - r.span.axisMin;
    if (r.axis === 'x') { orientZ = [1, 0, 0]; at = [r.span.axisMin, c[1], c[2]]; }
    else if (r.axis === 'y') { orientZ = [0, 1, 0]; at = [c[0], r.span.axisMin, c[2]]; }
    else { orientZ = [0, 0, 1]; at = [c[0], c[1], r.span.axisMin]; }
    cmds.push({
      c: 'extrude', name: r.name, contour: { d: r.diameter }, len, material: mat.nativeName,
      orientZ, orientY, at,
    });
  }

  const fasteners = opts.buildFasteners
    ? opts.buildFasteners({ geo, refs })
    : [];
  cmds.push(...fasteners);

  cmds.push({ c: 'blockEnd' });
  for (const [k, v] of Object.entries(rootProps)) {
    cmds.push({ c: 'prop', ref: rootRef, key: k, value: v });
  }
  return { cmds, rootRef, refs };
}

/** deleteTop ТОЛЬКО по composite-ключу управляемого root (ТЗ 12). */
export function emitDeleteManagedRoot(rootKey: string): V5Cmd {
  return { c: 'deleteTop', match: { prop: { key: 'rootKey', value: rootKey } } };
}
