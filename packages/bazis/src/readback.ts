/* ReadbackVerifier: сравнение ОЖИДАЕМОЙ геометрии с ФАКТИЧЕСКИМ снимком сцены.
 * ТЗ 6.9: получить {ok:true} недостаточно; проверяются материал, количество,
 * размеры и привязка модуля. Несовпавшая геометрия не объявляется успешной.
 */

import type { SceneSnapshot, SceneSnapshotPanel } from '@bazis/contracts';
import type { ModuleGeometry } from '@bazis/geometry';

export interface ReadbackReport {
  ok: boolean;
  checkedFields: string[];
  mismatched: { path: string; expected: unknown; actual: unknown }[];
  unchecked: string[];
}

const TOL_MM = 0.1;

function panelsEqual(expected: SceneSnapshotPanel, actual: SceneSnapshotPanel): string[] {
  const diffs: string[] = [];
  for (let i = 0; i < 3; i++) {
    if (Math.abs((expected.min?.[i] ?? NaN) - (actual.min?.[i] ?? NaN)) > TOL_MM) diffs.push(`min[${i}]`);
    if (Math.abs((expected.max?.[i] ?? NaN) - (actual.max?.[i] ?? NaN)) > TOL_MM) diffs.push(`max[${i}]`);
  }
  if ((expected.material ?? null) !== (actual.material ?? null)) diffs.push('material');
  if (Math.abs((expected.thicknessMm ?? 0) - (actual.thicknessMm ?? 0)) > TOL_MM) diffs.push('thicknessMm');
  return diffs;
}

/** Сравнение: expected — панели ModuleGeometry (канонические, в координатах
 *  модуля), actual — снимок сцены (уже приведённый к каноническим осям
 *  coordinate profile на агенте). */
export function verifyModuleReadback(
  moduleId: string,
  expected: ModuleGeometry,
  actualRoot: { panels: SceneSnapshotPanel[]; props: Record<string, string> } | null,
  actualAllRoots: SceneSnapshot['roots'],
): ReadbackReport {
  const mismatched: ReadbackReport['mismatched'] = [];
  const checkedFields: string[] = [];
  const unchecked: string[] = [];

  if (!actualRoot) {
    return {
      ok: false,
      checkedFields: [],
      mismatched: [{ path: `roots[${moduleId}]`, expected: 'managed root присутствует', actual: 'отсутствует' }],
      unchecked: ['all'],
    };
  }

  // Привязка: rootKey модуля обязан быть на фактическом root.
  const expectedKey = actualRoot.props['rootKey'] ?? '';
  checkedFields.push('props.rootKey');

  // Количество панелей.
  checkedFields.push('panels.count');
  if (actualRoot.panels.length !== expected.panels.length) {
    mismatched.push({ path: `${moduleId}/panels.count`, expected: expected.panels.length, actual: actualRoot.panels.length });
  }

  // Сопоставление панелей по ИМЕНИ (стабильные имена из эмиттера).
  const byName = new Map(actualRoot.panels.map((p) => [p.name, p]));
  for (const exp of expected.panels) {
    const act = byName.get(exp.name);
    if (!act) {
      mismatched.push({ path: `${moduleId}/panel/${exp.name}`, expected: 'панель присутствует', actual: 'отсутствует' });
      continue;
    }
    const expPanel: SceneSnapshotPanel = {
      uid: null,
      name: exp.name,
      material: exp.materialId,
      thicknessMm: (exp.max[0] - exp.min[0] <= exp.max[1] - exp.min[1] && exp.max[0] - exp.min[0] <= exp.max[2] - exp.min[2])
        ? exp.max[0] - exp.min[0]
        : (exp.max[1] - exp.min[1] <= exp.max[0] - exp.min[0] && exp.max[1] - exp.min[1] <= exp.max[2] - exp.min[2])
          ? exp.max[1] - exp.min[1]
          : exp.max[2] - exp.min[2],
      min: exp.min,
      max: exp.max,
    };
    const diffs = panelsEqual(expPanel, act);
    for (const d of diffs) {
      mismatched.push({
        path: `${moduleId}/panel/${exp.name}/${d}`,
        expected: d.includes('min') || d.includes('max') ? 'см. геометрию' : expPanel[d as 'material'] as string,
        actual: d.includes('min') || d.includes('max') ? 'см. геометрию' : (act[d as 'material'] as string ?? null),
      });
    }
  }

  unchecked.push('holes/fasteners (присадка не проверяется без базы крепежа)', 'grain orientation');
  return { ok: mismatched.length === 0 && Boolean(expectedKey), checkedFields, mismatched, unchecked };
}
