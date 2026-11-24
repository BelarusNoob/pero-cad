/* Генерация команд крепежа (ТЗ 8.4, 12): корпус стягивается конфирматами,
 * полки сидят на полкодержателях. Позиции — из официальной базы BOYARD,
 * сервер прикладывает её одной командой fastenerDB ДО любых fastener.
 *
 * Координаты — канонические (X — ширина, Y — высота, Z — глубина), те же,
 * что у панелей: параметризация согласована с ModuleGeometry шкафа.
 *
 * Семантика якоря: at — точка входа оси в панель drill[0] (наружная
 * плоскость сквозной панели), orientZ — направление оси крепежа.
 * t1/t2 — толщины панелей drill[0]/drill[1]; MakeFastener натива строит
 * сверловку по ним, DrillHoles(p1, p2) наносит отверстия на обе панели.
 */

import type { V5Cmd } from '@bazis/contracts';
import type { ModuleGeometry } from '@bazis/geometry';
import { findFastener, bundledFastenerDb, FASTENER_POSITIONS, type FastenerDB } from '@bazis/catalogs';

/** Отступ конфирмата от переднего/заднего торца горизонтальной панели. */
const CONFIRMAT_EDGE_INSET_MM = 50;

/** Команда fastenerDB (одна на job, до всех fastener). */
export function emitFastenerDb(): V5Cmd | null {
  const db = bundledFastenerDb();
  if (!db) return null;
  return { c: 'fastenerDB', id: db.id, b64: db.b64 };
}

/** Крепёж шкафа: конфирматы дно/крышка ↔ боковины, полкодержатели полок. */
export function buildCabinetFasteners(
  ctx: { geo: ModuleGeometry; refs: Map<string, number> },
  db: FastenerDB,
): V5Cmd[] {
  const { geo, refs } = ctx;
  const cmds: V5Cmd[] = [];
  // id панелей имеют префикс '<moduleId>/'; ищем по семантическому суффиксу.
  const byRole = new Map(geo.panels.map((p) => [p.id.split('/').pop() ?? p.id, p]));
  const sideL = byRole.get('side-l');
  const sideR = byRole.get('side-r');
  if (!sideL || !sideR) return cmds;
  const sideT = sideL.max[0] - sideL.min[0];

  // 1. Конфирматы: через боковину в торец дна/крышки — по 2 на угол (8 на корпус).
  const confirmat = findFastener(db, FASTENER_POSITIONS.confirmat);
  for (const horizId of ['bottom', 'top']) {
    const h = byRole.get(horizId);
    if (!h || !confirmat || !refs.has(h.id)) continue;
    const ht = h.max[1] - h.min[1];
    const y = h.min[1] + ht / 2;
    for (const z of [geo.boundingBox.min[2] + CONFIRMAT_EDGE_INSET_MM,
                     geo.boundingBox.max[2] - CONFIRMAT_EDGE_INSET_MM]) {
      // слева: вход в наружную плоскость боковины (x=sideL.min), ось +X
      cmds.push(fastenerCmd(FASTENER_POSITIONS.confirmat, sideT, ht, 0,
        [1, 0, 0], [0, 1, 0], [sideL.min[0], y, z], refs.get(sideL.id)!, refs.get(h.id)!));
      // справа: вход снаружи (x=sideR.max), ось −X
      cmds.push(fastenerCmd(FASTENER_POSITIONS.confirmat, sideT, ht, 0,
        [-1, 0, 0], [0, 1, 0], [sideR.max[0], y, z], refs.get(sideR.id)!, refs.get(h.id)!));
    }
  }

  // 2. Полкодержатели: 4 на полку (по 2 гнезда в каждой боковине).
  //    Гнездо Ø5×9 из официальной базы; ось штифта — на уровне низа полки
  //    плюс паспортное смещение y (у Boyard D5: 2.5 мм).
  const pin = findFastener(db, FASTENER_POSITIONS.shelfPin);
  if (pin && refs.has(sideL.id) && refs.has(sideR.id)) {
    const pinY = pin.y ?? 2.5;
    for (const p of geo.panels) {
      if (!(p.id.split('/').pop() ?? '').startsWith('shelf') || !refs.has(p.id)) continue;
      const st = p.max[1] - p.min[1];
      const y = p.min[1] + pinY;
      for (const z of [p.min[2] + 60, p.max[2] - 60]) {
        // слева: гнездо из внутренней плоскости боковины, ось −X
        cmds.push(fastenerCmd(FASTENER_POSITIONS.shelfPin, sideT, st, pinY,
          [-1, 0, 0], [0, 1, 0], [sideL.max[0], y, z], refs.get(sideL.id)!, refs.get(p.id)!));
        // справа: из внутренней плоскости (x=sideR.min), ось +X
        cmds.push(fastenerCmd(FASTENER_POSITIONS.shelfPin, sideT, st, pinY,
          [1, 0, 0], [0, 1, 0], [sideR.min[0], y, z], refs.get(sideR.id)!, refs.get(p.id)!));
      }
    }
  }
  return cmds;
}

function fastenerCmd(
  pos: string, t1: number, t2: number, offset: number,
  orientZ: [number, number, number], orientY: [number, number, number],
  at: [number, number, number], drillP1: number, drillP2: number,
): V5Cmd {
  return { c: 'fastener', pos, t1, t2, offset, orientZ, orientY, at, drill: [drillP1, drillP2] };
}
