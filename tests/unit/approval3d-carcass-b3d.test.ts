import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { verifySketch } from '../../apps/api/src/web/approval3d-sketch-verify.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { framePoint } from '../../packages/web-model/src/frames.js';
import { nativeProperties, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { compile, type CarcassMember } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const open = { type: 'open', count: 2 };
const narrow = { name: 'Шкаф', kind: 'case', size: [44, 720, 400], bands: [{ columns: [open] }] };
const rust = async (scene: Scene) => exportB3dBytesForTest(scene);
function revision(recipe: object) {
  const spec = JSON.parse(JSON.stringify(recipeSpec(recipe)));
  return { recipe, spec, scene: compile(spec) };
}

it('проверяет рецепт без контрольных отрезков и отклоняет неподтверждённый состав до запуска экспортёра', async () => {
  const exporter = vi.fn(async () => Buffer.from('BZ85'));
  const recipe = { ...narrow, carcassThicknessMm: 16 };
  const model = revision(recipe);
  const requirements = { carcassThicknessMm: 16 };
  for (const input of [
    { ...model, recipe: { ...recipe, carcassThicknessMm: 18 } },
    { ...model, recipe: undefined, requirements },
    { ...model, requirements: { carcassThicknessMm: 18 } },
    { ...model, recipe: { ...recipe, bands: [{ columns: [{ type: 'open' }] }] } },
  ]) await expect(exportApprovalSketch(input, exporter)).rejects.toMatchObject({ statusCode: 422 });
  expect(exporter).not.toHaveBeenCalled();
});

describe.skipIf(!hasB3dExporter)('Толщина корпуса в B3D', () => {
  it('CLI проверяет отпечаток рецепта даже без контрольных отрезков', () => {
    const root = mkdtempSync(join(tmpdir(), 'pero-sketch-carcass-'));
    const folder = join(root, 'v001');
    const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
    const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
      '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
    ));
    const run = (file: string) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/sketch.mjs', folder, file], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', windowsHide: true,
      env: { ...process.env, BAZIS_B3D_EXPORTER: executable }, timeout: 15_000,
    });
    try {
      mkdirSync(folder);
      const recipe = { ...narrow, carcassThicknessMm: 16 };
      const metadata = { name: recipe.name, version: 'v001', sources: [], createdAt: new Date().toISOString(),
        recipeSha256: hash(JSON.stringify(recipe)) };
      for (const [name, data] of Object.entries({ ...revision(recipe), metadata }))
        writeFileSync(join(folder, name + '.json'), JSON.stringify(data));
      const output = join(root, 'ЭСКИЗ-1.b3d');
      const result = run(output);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        sha256: hash(readFileSync(output)), carcass: { thicknessMm: 16, panelCount: 5 },
      });
      writeFileSync(join(folder, 'recipe.json'), JSON.stringify(narrow));
      const changed = join(root, 'ЭСКИЗ-2.b3d');
      expect(run(changed).stderr).toMatch(/рецепт/iu);
      expect(existsSync(changed)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it('сохраняет прежние байты без замера и передаёт узкую полку как панель с заданной толщиной', async () => {
    const old = revision(narrow);
    const legacy = await exportApprovalSketch(old, rust);
    expect(legacy.bytes.equals(await rust(sketchGeometry(old.scene).scene))).toBe(true);
    expect(legacy.report).not.toHaveProperty('carcass');
    const { bytes, report } = await exportApprovalSketch(revision({ ...narrow, carcassThicknessMm: 16 }), rust);
    const { members } = readApproval(bytes, 'measurement');
    expect(report.carcass).toMatchObject({ thicknessMm: 16, panelCount: 5 });
    const shelf = report.carcass!.members.find(p => p.role === 'shelf')!;
    expect(shelf).toMatchObject({ axis: 1, partId: 'unit.b1.s1.r1.shelf1', thicknessMm: 16 });
    const { node, world } = members.get(shelf.uid)!;
    expect(nativeProperties(node).get('PERO_PANEL_ID')).toBe(shelf.partId);
    expect(nativeValue(node, 'Type')).toBe(4002);
    expect(nativeValue(node, 'Thick')).toBe(16);
    expect(world).toEqual(shelf.world);
    expect(report.releaseAllowed).toBe(false);
  });

  it.each(['left', 'right'])('учитывает поворот двух ярусов поперечной тумбы %s', async pedestal => {
    const recipe = { kind: 'desk', name: 'Стол', size: [1650, 765, 1350], top: 'flush',
      desk: { pedestal, pedestalWidth: 430, perpendicular: true, support: 'panel', topDepth: 720, topInset: 120 },
      bands: [{ columns: [open] }, { columns: [open] }], carcassThicknessMm: 17.375 };
    const { report } = await exportApprovalSketch(revision(recipe), rust);
    expect(report.carcass!.members).toHaveLength(10);
    for (const { world, axis, thicknessMm } of report.carcass!.members) {
      expect(thicknessMm).toBe(17.375);
      const normal = framePoint({ ...world, origin: [0, 0, 0] }, [0, 0, 1]);
      expect(Math.abs(normal[axis === 0 ? 2 : 1])).toBeCloseTo(1, 12);
    }
  });

  it('отклоняет подмену одного Thick в пределах допуска общей проверки геометрии', async () => {
    const input = revision({ ...narrow, size: [600, 720, 400], carcassThicknessMm: 16 });
    await expect(exportApprovalSketch(input, async model => {
      model.panels.find(p => p.id === 'unit.b1.left')!.frame!.thickness += .0000001;
      return rust(model);
    })).rejects.toThrow(/обратную проверку/iu);
  });

  it('различает совпадающие габариты при другой нормали одной панели и прежнем Thick', async () => {
    const id = 'a.case';
    const spec = { name: 'Корпус', size: [48, 720, 400],
      cabinets: [{ id, thickness: 16, sections: [{ rows: [{ kind: 'open' }] }] }],
      overrides: { 'a.case.base': { grain: 'z' } } };
    const members: CarcassMember[] = [];
    const source = compile(spec, members);
    const { scene } = sketchGeometry(source);
    const bytes = await rust(scene);
    expect(() => verifySketch(bytes, scene, source)).not.toThrow();
    expect(() => verifySketch(bytes, scene, source, { thicknessMm: 16, panelCount: 4, members })).toThrow();
    const input = { spec, scene: source, requirements: { carcassThicknessMm: 16 } };
    const checked = await exportApprovalSketch(input, rust);
    expect(checked.report.carcass?.panelCount).toBe(4);
    await expect(exportApprovalSketch(input, async () => bytes)).rejects.toThrow(/обратную проверку/iu);
  });
});
