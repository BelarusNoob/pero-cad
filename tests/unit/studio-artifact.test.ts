import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.js';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { makeArtifact } from '../../studio/kernel/artifact.js';
import { parseKernelResult, type KernelScene } from '../../studio/kernel/runtime/result.js';

const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''),
  import.meta.url,
));

function sample(): KernelScene {
  const scene = {
    name: 'Проба гиба', units: 'mm', modules: [{ id: 'case', name: 'Корпус' }],
    materials: [{ id: 'board', name: 'Плита', color: '#BEA480' }],
    panels: [{
      id: 'round', name: 'Гиб', moduleId: 'case', materialId: 'board', plane: 'xy', edges: [],
      min: [0, 0, 0], max: [100, 180, 100],
      bend: { center: [0, 0], outerRadius: 100, thickness: 16, startDegrees: 0, arcDegrees: 90 },
      holes: [
        { name: 'Снаружи', center: [40, 40], diameter: 12, depth: 6, face: 'min' },
        { name: 'Изнутри', center: [40, 80], diameter: 12, depth: 8, face: 'max' },
        { name: 'Сквозная', center: [80, 140], diameter: 10, depth: 16, face: 'min' },
      ],
    }],
  };
  return parseKernelResult(Buffer.from(JSON.stringify({ ok: true, scene }))).scene;
}

function movingSample(): KernelScene {
  const scene = sample();
  scene.materials.push({ id: 'edge', name: 'Шпон', color: '#97643F' });
  scene.groups = [{ id: 'slide', moduleId: 'case', name: 'Короб',
    linearMotion: { origin: [400, 5, 7], delta: [0, 0, -350] } }];
  scene.explicitGroupFrames = true;
  scene.panels.push({
    id: 'face', name: 'Зеркальный сектор', moduleId: 'case', groupId: 'slide', materialId: 'board', plane: 'xy',
    min: [400, 5, 7], max: [416, 105, 107], holes: [],
    frame: { origin: [400, 5, 7], rotation: [0.5, 0.5, 0.5, 0.5], width: 100, height: 100, thickness: 16 },
    contours: [[
      { type: 'line', start: [100, 0], end: [0, 0] },
      { type: 'arc', start: [0, 0], end: [100, 100], center: [100, 0], clockwise: true },
      { type: 'line', start: [100, 100], end: [100, 0] },
    ]],
    edges: [{ contourIndex: 0, segmentIndex: 1, materialId: 'edge', thickness: 1, width: 23 }],
  });
  scene.solids = [{
    id: 'pull', name: 'Ручка', moduleId: 'case', groupId: 'slide', materialId: 'board',
    min: [390, 40, 35], max: [410, 60, 55],
    frame: { origin: [390, 50, 45], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    geometry: { kind: 'turned', profile: [
      { type: 'line', start: [0, 0], end: [10, 0] },
      { type: 'line', start: [10, 0], end: [10, 20] },
      { type: 'line', start: [10, 20], end: [0, 20] },
      { type: 'line', start: [0, 20], end: [0, 0] },
    ] },
  }];
  return scene;
}

describe('Граница записи артефакта', () => {
  it('передаёт причину отмены ещё до запуска CLI', async () => {
    const reason = new Error('Построение отменено');
    await expect(makeArtifact(sample(), exporter, AbortSignal.abort(reason))).rejects.toBe(reason);
  });

  it('не ищет исполняемый файл по относительному имени и отвергает лишние поля задания', async () => {
    await expect(makeArtifact(sample(), 'pero-b3d-export')).rejects.toThrow(/абсолютный путь/u);
    const source = { ...sample(), exporterPath: 'another' };
    await expect(makeArtifact(source, exporter)).rejects.toThrow(/некорректные данные/u);
  });
});

describe.skipIf(!hasB3dExporter)('Общая проверка B3D и 3D студии', () => {
  it('строит GLB по повторно прочитанному гибу с выборками и сохраняет ограничения измерений', async () => {
    const result = await makeArtifact(sample(), exporter);
    expect(result.b3d.toString('ascii', 0, 4)).toBe('BZ85');
    expect(result.glb.toString('ascii', 0, 4)).toBe('glTF');
    expect(result.scene.panels).toMatchObject([{
      id: 'b3d-101', sourcePartId: 'round', name: 'Гиб', bend: { outerRadius: 100 },
      holes: [{ depth: 6, face: 'min' }, { depth: 8, face: 'max' }, { depth: 16 }],
    }]);
    // У гиба радиус 100, толщина 16. Дно наружного кармана лежит на радиусе
    // 100 − 6, внутреннего на радиусе 84 + 8. Смотрим вершины доставляемого GLB.
    const vertices = Array.from(readGlbTriangles(result.glb), item => item.triangle).flat();
    for (const [height, radius] of [[40, 94], [80, 92]]) {
      expect(vertices.some(([x, y, z]) => Math.abs(y - height) < 6.01 &&
        Math.abs(Math.hypot(x, z) - radius) < 0.002)).toBe(true);
    }
    expect(result.readback).toMatchObject({ verified: true, complete: false });
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.stringMatching(/на гнутой панели/u), expect.stringMatching(/сторона входа сквозной/u),
    ]));
    const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
    expect(result.hashes).toEqual({
      b3d: sha(result.b3d), glb: sha(result.glb), scene: sha(JSON.stringify(result.scene)),
    });
  });

  it('двигает только сектор и точёную ручку, восстанавливает цвет кромки из B3D', async () => {
    const { scene, glb, readback, issues } = await makeArtifact(movingSample(), exporter);
    expect(readback.slides).toEqual([{
      id: 'slide', origin: [400, 5, 7], delta: [0, 0, -350], movingIds: ['face', 'pull'],
    }]);
    expect(scene.motions).toMatchObject([{ kind: 'drawer', label: 'Короб' }]);
    expect(scene.estimatedMotionIds).toBeUndefined();
    const [motion] = scene.motions!;
    const minZ = (fraction: number) => {
      const positions = new Map<string, number>();
      for (const { partId, triangle } of readGlbTriangles(glb, scene, new Map([[motion.id, fraction]]))) {
        if (partId) positions.set(partId, Math.min(positions.get(partId) ?? Infinity, ...triangle.map(p => p[2])));
      }
      return positions;
    };
    const closed = minZ(0), open = minZ(1);
    for (const part of [...scene.panels, ...scene.solids!]) {
      expect(open.get(part.id)! - closed.get(part.id)!).toBeCloseTo(part.sourcePartId === 'round' ? 0 : -350, 6);
    }
    expect(scene.materials.find(m => m.kind === 'edge')).toMatchObject({ name: 'Шпон', color: '#97643f', appearanceEstimate: false });
    expect(issues).toContainEqual(expect.stringMatching(/взят из задания/u));
    expect(issues).toContainEqual(expect.stringMatching(/кромки «Шпон»/u));
  });

  it('отклоняет утраченный при импорте исходный идентификатор детали', async () => {
    const scene = sample();
    scene.panels[0].id = 'деталь';
    await expect(makeArtifact(scene, exporter)).rejects.toThrow(/идентификатор/u);
  });

  it('не принимает усечённое при импорте название детали', async () => {
    const scene = sample();
    scene.panels[0].name = 'Гиб ';
    await expect(makeArtifact(scene, exporter)).rejects.toThrow(/название/u);
  });

  it('отклоняет потерю идентификатора подвижной группы при наличии самого хода', async () => {
    const scene = movingSample();
    scene.groups![0].id = scene.panels[1].groupId = scene.solids![0].groupId = 'ящик';
    await expect(makeArtifact(scene, exporter)).rejects.toThrow(/групп/u);
  });

  it('не принимает утраченный при импорте идентификатор материала', async () => {
    const scene = sample();
    scene.materials[0].id = scene.panels[0].materialId = 'плита';
    await expect(makeArtifact(scene, exporter)).rejects.toThrow(/материала/u);
  });

  it('не подменяет исходную ширину кромки расчётной без предупреждения', async () => {
    const scene = movingSample();
    delete scene.panels[1].edges[0].width;
    const result = await makeArtifact(scene, exporter);
    expect(result.issues).toContainEqual(expect.stringMatching(/ширина кромки/u));
  });
});
