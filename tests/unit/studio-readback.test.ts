import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { readbackB3d } from '../../studio/kernel/readback.js';

function sample(): Scene {
  const min: Scene['bounds']['min'] = [130, 185, -80], max: Scene['bounds']['max'] = [430, 203, 220];
  return {
    name: 'Проба радиуса', units: 'mm', bounds: { min, max },
    modules: [{ id: 'test', name: 'Образец' }],
    materials: [
      { id: 'board', name: 'Плита', color: '#BA9274', thickness: 18, kind: 'board', unit: 'м²' },
      { id: 'band', name: 'Кромка', color: '#946342', thickness: 0.5, kind: 'edge', unit: 'м' },
    ],
    panels: [{
      id: 'shelf', moduleId: 'test', materialId: 'board', name: 'Полка', role: 'shelf', plane: 'xz',
      min, max, holes: [], edges: [],
      contours: [[
        { type: 'line', start: [0, 0], end: [300, 0] },
        { type: 'arc', start: [300, 0], end: [0, 300], center: [0, 0], clockwise: false },
        { type: 'line', start: [0, 300], end: [0, 0] },
      ], [{ type: 'circle', center: [85, 90], radius: 16 }]],
    }],
  };
}

describe.skipIf(!hasB3dExporter)('Чтение геометрии студии из записанного B3D', () => {
  it('CLI возвращает JSON для записанного файла и ошибку при сдвиге задания', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-readback-'));
    try {
      const source = join(dir, 'сцена.json'), file = join(dir, 'результат.b3d');
      const script = fileURLToPath(new URL('../../studio/kernel/readback.ts', import.meta.url));
      const run = () => spawnSync(process.execPath, ['--import', 'tsx', script, source, file], { encoding: 'utf8' });
      const scene = sample();
      writeFileSync(source, JSON.stringify(scene));
      writeFileSync(file, exportB3dBytesForTest(scene));
      const passed = run();
      expect(passed.status, passed.stderr).toBe(0);
      expect(JSON.parse(passed.stdout)).toMatchObject({ verified: true, parts: [{ id: 'shelf' }] });
      writeFileSync(source, JSON.stringify({ ...scene, units: 'cm' }));
      const wrongUnits = run();
      expect(wrongUnits.status).toBe(1);
      expect(wrongUnits.stderr).toMatch(/миллиметр/u);
      scene.panels[0].min[1]++;
      scene.panels[0].max[1]++;
      writeFileSync(source, JSON.stringify(scene));
      const failed = run();
      expect(failed.status).toBe(1);
      expect(failed.stdout).toBe('');
      expect(failed.stderr).toMatch(/shelf.*положение/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('не выдаёт точку на развёртке гнутой панели за мировую точку входа выборки', () => {
    const scene = sample();
    scene.bounds = { min: [130, 65, -80], max: [450, 425, 240] };
    scene.panels = [{
      ...scene.bounds, id: 'bend', moduleId: 'test', materialId: 'board', name: 'Гиб', role: 'side',
      plane: 'xy', holes: [{ center: [150, 135], diameter: 8, depth: 10, face: 'max' }], edges: [],
      bend: { center: [130, -80], outerRadius: 320, thickness: 18, startDegrees: 0, arcDegrees: 90 },
    }];
    const report = readbackB3d(exportB3dBytesForTest(scene), scene);
    expect(report.complete).toBe(false);
    expect(report.limitations[0]).toMatch(/bend.*гнутой/u);
    expect(report.parts[0].cuts[0]).toMatchObject({ entry: null, direction: null, diameter: 8, depth: 10 });
  });

  it('измеряет гиб через нулевой угол по двум дугам и отделяет развёртку от мирового контура', () => {
    const scene = sample();
    scene.bounds = { min: [130, 65, -400], max: [450, 425, 240] };
    scene.panels = [{
      ...scene.bounds, id: 'bend', moduleId: 'test', materialId: 'board', name: 'Гиб', role: 'side',
      plane: 'xy', holes: [], edges: [],
      bend: { center: [130, -80], outerRadius: 320, thickness: 18, startDegrees: 270, arcDegrees: 180 },
    }];
    const bytes = exportB3dBytesForTest(scene);
    scene.panels[0].bend!.outerRadius += 0.0005;
    const [part] = readbackB3d(bytes, scene).parts;
    expect(part.segments).toEqual([]);
    expect(part.bend).toMatchObject({
      center: xyz(130, 65, -80), outerRadius: 320, startDegrees: expect.closeTo(270), arcDegrees: expect.closeTo(180),
      path: [{ type: 'arc' }, { type: 'arc' }],
    });
    expect(part.development).toHaveLength(4);
    scene.panels[0].bend!.outerRadius = 321;
    expect(() => readbackB3d(bytes, scene)).toThrow(/радиус/u);
  });

  it('сообщает о неразличимых кромках при подмене материала одноимённым', () => {
    const scene = sample();
    scene.materials[1].name = 'ПВХ';
    scene.materials.push({ ...scene.materials[1], id: 'white', color: '#FFFFFF' });
    const { edges } = scene.panels[0];
    edges.push({ contourIndex: 0, segmentIndex: 1, materialId: 'band', thickness: 0.5, width: 22 });
    const bytes = exportB3dBytesForTest(scene);
    edges[0].materialId = 'white';
    const report = readbackB3d(bytes, scene);
    expect(report.complete).toBe(false);
    expect(report.limitations).toEqual([expect.stringMatching(/shelf.*кромки.*ПВХ.*идентификатор.*цвет/u)]);
  });

  it('связывает кромки с участками внешнего контура и выреза в порядке обхода B3D', () => {
    const scene = sample();
    scene.panels[0].edges.push(
      { contourIndex: 0, segmentIndex: 0, materialId: 'band', thickness: 0.5, width: 22 },
      { contourIndex: 1, segmentIndex: 0, materialId: 'band', thickness: 0.5, width: 20 },
    );
    const report = readbackB3d(exportB3dBytesForTest(scene), scene);
    expect(report.parts[0].edges).toEqual([
      { contourIndex: 0, segmentIndex: 2, nativeIndex: 2, material: 'Кромка', thickness: 0.5, width: 22 },
      { contourIndex: 1, segmentIndex: 0, nativeIndex: 3, material: 'Кромка', thickness: 0.5, width: 20 },
    ]);
  });

  it('проверяет сторону отдельно для каждой почти сквозной выборки независимо от порядка задания', () => {
    const scene = sample();
    const { holes } = scene.panels[0];
    holes.push(
      { center: [150, 135], diameter: 8, depth: 17.999, face: 'max' },
      { center: [60, 180], diameter: 8, depth: 17.999, face: 'min' },
    );
    const bytes = exportB3dBytesForTest(scene);
    holes.reverse();
    expect(readbackB3d(bytes, scene).complete).toBe(true);
    holes[0].face = 'max';
    holes[1].face = 'min';
    expect(() => readbackB3d(bytes, scene)).toThrow(/shelf.*сторона/u);
  });

  it.each([[17.999, 18], [18, 17.999]])(
    'не путает глухую и сквозную выборки при глубине в файле %s мм и в задании %s мм', (actual, expected) => {
      const scene = sample();
      const { holes } = scene.panels[0];
      holes.push({ center: [150, 135], diameter: 8, depth: actual, face: 'max' });
      const bytes = exportB3dBytesForTest(scene);
      holes[0].depth = expected;
      expect(() => readbackB3d(bytes, scene)).toThrow(/shelf.*сквозн/u);
    });

  it('для сквозной выборки не восстанавливает неизвестную сторону из задания', () => {
    const scene = sample();
    scene.panels[0].holes.push({ center: [150, 135], diameter: 8, depth: 18, face: 'max' });
    const bytes = exportB3dBytesForTest(scene);
    scene.panels[0].holes[0].face = 'min';
    const report = readbackB3d(bytes, scene);
    expect(report.complete).toBe(false);
    expect(report.limitations[0]).toMatch(/shelf.*сторон/u);
    expect(report.parts[0].cuts[0]).toMatchObject({
      type: 'TFurnCut', entry: null, direction: null, face: null, diameter: 8, depth: 18,
    });
  });

  it('измеряет обе стороны выборок по сечению TFurnCut без выхода инструмента за пласть', () => {
    const scene = sample();
    scene.panels[0].holes.push(
      { center: [150, 135], diameter: 8, depth: 10, face: 'max' },
      { center: [60, 180], diameter: 6, depth: 9, face: 'min' },
    );
    const bytes = exportB3dBytesForTest(scene);
    const [first] = scene.panels[0].holes;
    first.depth += 0.001;
    first.center[0] += 0.001;
    const report = readbackB3d(bytes, scene);
    expect(report.complete).toBe(true);
    expect(report.parts[0].cuts).toMatchObject([
      { type: 'TFurnCut', entry: xyz(280, 203, 55), direction: xyz(0, -1, 0), diameter: 8, depth: 10, face: 'max' },
      { type: 'TFurnCut', entry: xyz(190, 185, 100), direction: xyz(0, 1, 0), diameter: 6, depth: 9, face: 'min' },
    ]);
    first.face = 'min';
    expect(() => readbackB3d(bytes, scene)).toThrow(/сторона/u);
  });

  it('обнаруживает дублирование идентификатора в задании, даже если число деталей совпадает', () => {
    const scene = sample();
    scene.panels.push({ ...scene.panels[0], id: 'upper', min: [130, 300, -80], max: [430, 318, 220] });
    scene.bounds.max = [430, 318, 220];
    const bytes = exportB3dBytesForTest(scene);
    scene.panels[1] = structuredClone(scene.panels[0]);
    expect(() => readbackB3d(bytes, scene)).toThrow(/идентификатор/u);
  });

  it('отклоняет файл, если в задании изменено направление дуги при прежних габаритах', () => {
    const scene = sample(), bytes = exportB3dBytesForTest(scene);
    const arc = scene.panels[0].contours![0][1];
    if (arc.type !== 'arc') throw new Error('В образце нет дуги');
    arc.clockwise = true;
    expect(() => readbackB3d(bytes, scene)).toThrow(/контур/u);
  });

  it('измеряет контур в мировых осях по файлу даже при расхождении задания в пределах допуска', () => {
    const scene = sample(), bytes = exportB3dBytesForTest(scene);
    scene.panels[0].max[1] += 0.001;
    scene.panels[0].min[0] += 0.001;
    const report = readbackB3d(bytes, scene);
    expect(report).toMatchObject({ profile: '10.13', verified: true, complete: true, limitations: [] });
    const [shelf] = report.parts;
    expect(shelf).toMatchObject({ id: 'shelf', type: 4002, thickness: 18, bend: null });
    expect(shelf.segments).toEqual(expect.arrayContaining([
      { type: 'line', start: xyz(130, 185, -80), end: xyz(130, 185, 220) },
      { type: 'arc', start: xyz(130, 185, 220), end: xyz(430, 185, -80),
        center: xyz(130, 185, -80), radius: 300, clockwise: false },
      { type: 'circle', center: xyz(215, 185, 10), radius: 16 },
    ]));
  });
});

function xyz(x: number, y: number, z: number) {
  return [x, y, z].map(value => expect.closeTo(value, 7));
}
