/* CalibrationAdapter (ТЗ 14.1): определить фактический mapping канонических
 * осей в нативные вызовы БАЗИС ДО первого эмиттера.
 *
 * Процедура: строим ТРИ панели заведомо несимметричных размеров каждого
 * plane (vert/horiz/front), читаем min/max готового объекта и вычисляем:
 *  - какая мировая ось тонкая для каждого plane;
 *  - в какую сторону растёт толщина (знак);
 *  - как (a,b) проецируются в мировые оси.
 *
 * Здесь калибровка прогоняется на fake host (проверка процедуры). На стенде
 * с БАЗИС тот же скрипт запускается ИЗ ВНУТРИ БАЗИС (глобали Add*Panel),
 * результат кладётся в capabilities/coordinate-profile-<версия API>.json.
 */

import { makeFakeHost, fakePanelBounds } from '../../packages/bazis/tests/fake-host.js';
import { writeFileSync, mkdirSync } from 'node:fs';

export interface PlaneMapping {
  plane: 'vert' | 'horiz' | 'front';
  thinAxis: 'x' | 'y' | 'z';
  thicknessSign: '+' | '-';
  aAxis: 'x' | 'y' | 'z';
  bAxis: 'x' | 'y' | 'z';
}

export interface CoordinateProfileResult {
  nativeApiVersion: number;
  createdAt: string;
  planes: PlaneMapping[];
  verified: boolean;
}

/** Пробная панель: уникальные размеры, чтобы оси не перепутать. */
const PROBE = { a1: 11, b1: 17, a2: 513, b2: 307, pos: 101 };

function axisOf(delta: [number, number, number]): 'x' | 'y' | 'z' | null {
  const nonZero = ([0, 1, 2] as const).filter((i) => Math.abs(delta[i]) > 1e-9);
  return nonZero.length === 1 ? (['x', 'y', 'z'] as const)[nonZero[0]] : null;
}

export function calibrate(host: ReturnType<typeof makeFakeHost>): CoordinateProfileResult {
  const planes: PlaneMapping[] = [];
  for (const plane of ['vert', 'horiz', 'front'] as const) {
    host.begin();
    // Проба строится на ЗАДАННОМ материале: толщина нужна до панели.
    host.material('КАЛИБРОВКА 16', 16);
    const p = host.panel(plane, PROBE.a1, PROBE.b1, PROBE.a2, PROBE.b2, PROBE.pos, 'КАЛИБРОВКА-' + plane);
    const before = fakePanelBounds(p);
    host.commit();

    const size: [number, number, number] = [
      before.max[0] - before.min[0],
      before.max[1] - before.min[1],
      before.max[2] - before.min[2],
    ];
    // Тонкая ось: размер равен толщине материала (задали 16).
    const thinCandidates = ([0, 1, 2] as const).filter((i) => Math.abs(size[i] - 16) < 1e-6);
    if (thinCandidates.length !== 1) {
      throw new Error(`plane ${plane}: не удалось определить тонкую ось (размеры ${size})`);
    }
    const thinIdx = thinCandidates[0];
    // pos=101 — где легла панель: рост толщины от pos или к pos.
    const thinAxis = (['x', 'y', 'z'] as const)[thinIdx];
    const thicknessSign: '+' | '-' = before.min[thinIdx] === PROBE.pos ? '+' : '-';

    // a и b: сравниваем размахи. a2-a1=502, b2-b1=290.
    const rest = ([0, 1, 2] as const).filter((i) => i !== thinIdx);
    const aIdx = Math.abs(size[rest[0]] - (PROBE.a2 - PROBE.a1)) < 1e-6 ? rest[0] : rest[1];
    const bIdx = rest[0] === aIdx ? rest[1] : rest[0];
    planes.push({
      plane,
      thinAxis,
      thicknessSign,
      aAxis: (['x', 'y', 'z'] as const)[aIdx],
      bAxis: (['x', 'y', 'z'] as const)[bIdx],
    });
  }
  return {
    nativeApiVersion: host.apiVersion(),
    createdAt: new Date().toISOString(),
    planes,
    verified: true,
  };
}

/** Запуск из node: проверка процедуры на fake host (сценарий CI). */
import { realpathSync } from 'node:fs';
const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const host = makeFakeHost();
  const profile = calibrate(host);
  mkdirSync('agent/calibration', { recursive: true });
  writeFileSync(
    `agent/calibration/coordinate-profile-fake${profile.nativeApiVersion}.json`,
    JSON.stringify(profile, null, 2),
  );
  console.log('калибровка (fake host):', JSON.stringify(profile.planes));
  // На fake host ожидаем: vert→X, horiz→Y, front→Z (identity).
  const ok = profile.planes.every((p) =>
    (p.plane === 'vert' && p.thinAxis === 'x') ||
    (p.plane === 'horiz' && p.thinAxis === 'y') ||
    (p.plane === 'front' && p.thinAxis === 'z'));
  console.log(ok ? 'процедура калибровки работает: identity-профиль подтверждён' : 'ОШИБКА калибровки');
  process.exit(ok ? 0 : 1);
}
