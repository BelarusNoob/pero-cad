import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { type Scene, WebError } from '../../apps/api/src/web/types.js';
import { describe, expect, it, vi } from 'vitest';
import { checkApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { verifySketch } from '../../apps/api/src/web/approval3d-sketch-verify.js';

function revision() {
  const spec = { name: 'Пробный шкаф', size: [520, 720, 420],
    cabinets: [{ id: 'case', handle: 'bar', sections: [{ rows: [{ kind: 'door' }] }] }] };
  return JSON.parse(JSON.stringify(checkApproval(spec))) as ReturnType<typeof checkApproval>;
}

describe('Сохранённая 3D-редакция', () => {
  it('оставляет модель доступной для просмотра, но блокирует эскиз при возможной коллизии на ходу', async () => {
    const model = checkApproval({
      name: 'Пробный ход', size: [120, 40, 40],
      motions: [{ id: 'slide', name: 'Ход', kind: 'slide', delta: [80, 0, 0] }],
      parts: [20, 100].map((x, i) => ({ id: 'part' + i, name: 'Цилиндр', shape: 'cylinder', material: 'oak',
        size: [40, 40, 40], center: [x, 20, 20], ...(!i && { motion: 'slide' }) })),
    });
    expect(model.answer).toContain('пересечение габаритов');
    expect(Object.keys(model).sort()).toEqual(['answer', 'scene', 'spec']);
    const exportB3d = vi.fn(async () => Buffer.from('BZ85'));
    await expect(exportApprovalSketch(model, exportB3d)).rejects.toMatchObject({
      statusCode: 422, message: expect.stringMatching(/пересеч/iu),
    });
    expect(exportB3d).not.toHaveBeenCalled();
  });

  it('до экспорта сверяет даже поля сцены, не меняющие габариты', async () => {
    const { spec, scene } = revision();
    const exportB3d = vi.fn(async () => Buffer.from('BZ85'));
    for (const changed of [
      { ...scene, assumptions: ['Допущение'] },
      { ...scene, dimensionSources: { ...scene.dimensionSources, width: 'confirmed' } },
      { ...scene, motions: scene.motions.map(m => ({ ...m, angle: -1 })) },
      { ...scene, materials: { ...scene.materials, oak: { color: '#113355' } } },
      { ...scene, releaseAllowed: true },
    ]) {
      await expect(exportApprovalSketch({ spec, scene: changed }, exportB3d)).rejects.toThrow(/сцен/iu);
    }
    expect(exportB3d).not.toHaveBeenCalled();
  });

  it('проверяет всю глубину с ручкой, открывание и строгую структуру задания', async () => {
    const { spec, scene } = revision();
    const exportB3d = vi.fn(async () => Buffer.from('BZ85'));
    for (const requirements of [{ depth: 420 }, { doors: 2 }, { handles: 0 }, { unexpected: 123 }, null]) {
      await expect(exportApprovalSketch({ spec, scene, requirements }, exportB3d)).rejects.toBeInstanceOf(WebError);
    }
    await expect(exportApprovalSketch({ spec, scene: { ...scene, name: 'я'.repeat(600_000) } }, exportB3d))
      .rejects.toMatchObject({ statusCode: 413 });
    await expect(exportApprovalSketch({ spec: { ...spec, releaseAllowed: true }, scene }, exportB3d))
      .rejects.toBeInstanceOf(WebError);
    expect(exportB3d).not.toHaveBeenCalled();
  });

  it('скрывает путь и вывод процесса при отказе экспортёра', async () => {
    const exportB3d = vi.fn(async () => { throw new Error('/private/path'); });
    await expect(exportApprovalSketch(revision(), exportB3d)).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringMatching(/^((?!private).)*B3D((?!private).)*$/u),
    });
    expect(exportB3d).toHaveBeenCalledOnce();
  });

  it.each([[8, 422], [32 * 1024 * 1024 + 1, 413]])('отклоняет файл экспортёра длиной %i байт до выдачи эскиза', async (size, statusCode) => {
    // Вместо Rust дочерний Node возвращает дефектный файл в той же временной папке.
    const writer = `
      import { writeFileSync, truncateSync } from 'node:fs';
      import { basename } from 'node:path';
      const file = process.argv[1];
      if (basename(file) !== 'revision.b3d') process.exit(1);
      writeFileSync(file, 'BZ85fake', { flag: 'wx' });
      truncateSync(file, ${size});
      process.exit(0);
    `;
    vi.stubEnv('NODE_OPTIONS', '--import=data:text/javascript;base64,' + Buffer.from(writer).toString('base64'));
    try {
      await expect(exportApprovalSketch(revision(), b3dExport(process.execPath))).rejects.toMatchObject({ statusCode });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
const rust = b3dExport(executable);

describe.skipIf(!hasB3dExporter)('Обратное чтение полученного эскиза B3D', () => {
  it('принимает старый и новый эскиз для чтения, но требует от Rust исходный статический файл', async () => {
    const input = revision();
    const { scene } = sketchGeometry(input.scene);
    const raw = await rust(scene);
    const output = await exportApprovalSketch(input, async () => raw);
    expect(Object.keys(output).sort()).toEqual(['bytes', 'incompleteSize', 'report']);
    expect(output.bytes.equals(raw)).toBe(false);
    expect(output.report.warnings.join(' ')).toMatch(/анимаци/iu);
    expect(verifySketch(output.bytes, scene, input.scene)).toEqual(verifySketch(raw, scene, input.scene));
    await expect(exportApprovalSketch(input, async () => output.bytes)).rejects.toThrow(/обратную проверку/iu);
  });

  it('выдаёт байты Rust без изменений для неподвижной модели', async () => {
    const input = checkApproval({ name: 'Полка', size: [400, 18, 200],
      parts: [{ id: 'shelf', name: 'Полка', size: [400, 18, 200], min: [0, 0, 0], material: 'oak' }] });
    const raw = await rust(sketchGeometry(input.scene).scene);
    const output = await exportApprovalSketch(input, async () => raw);
    expect(output.bytes.equals(raw)).toBe(true);
    expect(output.report.motions).toBe(0);
  });

  it.each([0, 1, 2])('сверяет начало и конец подтверждённого габарита по оси %i', async axis => {
    const center = [60, 60, 60];
    center[axis] += .009;
    const input = checkApproval({
      name: 'Фасад', size: [120, 120, 120], dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
      confirmedBodyDepth: 120, confirmedOverallDepth: 120, confirmedFrontDepth: center[2] + 60,
      parts: [{ id: 'door.face', name: 'Фасад', material: 'oak', size: [120, 120, 120], center }],
    });
    await expect(exportApprovalSketch(input, rust).then(() => true)).rejects.toBeInstanceOf(WebError);
  });

  it('проверяет постоянное изображение заголовка и служебное имя документа', async () => {
    const input = revision();
    const bytes = await rust(sketchGeometry(input.scene).scene);
    const png = bytes.indexOf(Buffer.from('89504e470d0a1a0a', 'hex'));
    expect(png).toBeGreaterThan(0);
    const empty = Buffer.from(bytes);
    empty.fill(0, png, png + bytes.readUInt32LE(png - 4));
    const offset = bytes.indexOf(Buffer.from([1, 0, 0, 255, 1]), png + bytes.readUInt32LE(png - 4)) + 5;
    const doc = inflateSync(bytes.subarray(offset));
    const name = doc.indexOf(Buffer.from('Model', 'utf16le'));
    expect(name).toBeGreaterThan(0);
    doc.write('Other', name, 'utf16le');
    const changed = Buffer.concat([bytes.subarray(0, offset), deflateSync(doc)]);
    for (const damaged of [changed, empty])
      await expect(exportApprovalSketch(input, async () => damaged).then(() => true)).rejects.toThrow(/обратную проверку/iu);
  });

  it('считает все стойки и ручку, измеряет полный габарит и блокирует выпуск', async () => {
    const { spec, scene } = revision();
    const { bytes, report } = await exportApprovalSketch({
      spec, scene, requirements: { width: 520, height: 720, depth: 450, doors: 1, handles: 1 },
    }, rust);
    expect(bytes.subarray(0, 4).toString()).toBe('BZ85');
    expect(report).toMatchObject({
      kind: 'approval-sketch', version: 1, physicalDrillingVerified: false, connectionsVerified: false,
      releaseAllowed: false, parts: 9, motions: 1, dimensions: { width: 520, height: 720, depth: 450 },
      sha256: createHash('sha256').update(bytes).digest('hex'),
      details: { panels: 6, solids: 3, groups: 2, roundedContours: 1 },
    });
    expect(report.warnings.join(' ')).toMatch(/присад/iu);
    expect(report.warnings.join(' ')).toMatch(/скруглен/iu);
  });

  const changes: Record<string, (scene: Scene) => void> = {
    'утерянная роль ручки': s => {
      const props = s.groups![1].properties!;
      const key = 'PHOTO_PART_case.s1.r1.handle';
      const data = JSON.parse(props[key]);
      delete data.role;
      props[key] = JSON.stringify(data);
    },
    'название изделия только в заголовке': s => { s.name = 'Изделие'; },
    'маркировка группы': s => { delete s.groups![0].properties!.PERO_SKETCH_ONLY; },
    'угол открывания': s => {
      const props = s.groups![1].properties!;
      props.PHOTO_MOTION_JSON = JSON.stringify({ ...JSON.parse(props.PHOTO_MOTION_JSON), angle: -1 });
    },
    'материал прежних размеров': s => { s.materials[0].color = '#112233'; },
    'упрощённый контур ручки': s => {
      const shape = s.solids!.find(x => x.id.endsWith('.handle'))!.geometry;
      if (shape.kind !== 'extrusion') throw new Error();
      shape.contours[0] = shape.contours[0].map(p => p.type === 'arc' ? { type: 'line', start: p.start, end: p.end } : p);
    },
    'другая группа стойки ручки': s => { s.solids![0].groupId = 'fixed'; },
    'пропавшая стойка ручки': s => { s.solids!.shift(); },
    'дополнительная группа': s => { s.groups!.push({ id: 'foreign', moduleId: 'sketch', name: 'Посторонняя группа' }); },
    'изменённое имя панели': s => { s.panels[0].name = 'Стойка'; },
    'ссылка на другую деталь': s => { s.panels[0].sourcePartId = 'other'; },
    'встречный сдвиг группы и её деталей с теми же мировыми координатами': s => {
      s.groups![1].translation = [2, 0, 0];
    },
    'смещение внутри допуска общей проверки 0,002 мм': s => {
      const panel = s.panels[1];
      panel.frame!.origin[0] += .0015;
      panel.min[0] += .0015;
      panel.max[0] += .0015;
    },
  };
  it.each(Object.keys(changes))('отклоняет подмену, которую экспортировал Rust (%s)', async key => {
    let exported = false;
    await expect(exportApprovalSketch(revision(), async scene => {
      changes[key](scene);
      const bytes = await rust(scene);
      exported = true;
      return bytes;
    })).rejects.toThrow(/обратную проверку/iu);
    expect(exported).toBe(true);
  });

  it('обнаруживает обрыв файла и данные после сжатого документа', async () => {
    const input = revision();
    const bytes = await rust(sketchGeometry(input.scene).scene);
    for (const damaged of [bytes.subarray(0, -4), Buffer.concat([bytes, Buffer.of(1)])])
      await expect(exportApprovalSketch(input, async () => damaged)).rejects.toThrow(/обратную проверку/iu);
  });

  it('проверяет тела вращения, призму и декоративный пояс без панелей', async () => {
    const input = checkApproval({
      name: 'Пробный набор', size: [400, 150, 100],
      parts: [
        { id: 'цилиндр', shape: 'cylinder', size: [40, 150, 40], center: [20, 75, 50] },
        { id: 'sphere', shape: 'sphere', size: [50, 50, 100], center: [100, 75, 50] },
        { id: 'prism', shape: 'prism', size: [40, 20, 40], center: [180, 75, 50], rotation: [0, .4, 0],
          outline: [[-20, -20], [-20, 20], [20, 20]] },
        { id: 'trim', size: [100, 15, 5], center: [350, 75, 50], grain: 'z', radius: 2 },
      ].map(p => ({ ...p, name: 'Деталь', material: 'walnut' })),
    });
    const { report } = await exportApprovalSketch(input, rust);
    expect(report.dimensions).toEqual({ width: 400, depth: 100, height: 150 });
    expect(report.details).toMatchObject({ panels: 0, solids: 4, extrudedBoxes: 1, turnedProfiles: 1 });
    expect(report.warnings.join(' ')).toContain('выдавливания');
  });

  it('отклоняет подмену другой редакцией и лишнюю присадку', async () => {
    const { spec, scene } = revision();
    const painted = checkApproval({ ...spec, overrides: { 'case.left': { material: 'white' } } });
    const bytes = await rust(sketchGeometry(painted.scene).scene);
    await expect(exportApprovalSketch({ spec, scene }, async () => bytes)).rejects.toThrow(/обратную проверку/iu);
    let produced = false;
    await expect(exportApprovalSketch({ spec, scene }, async model => {
      model.panels[1].holes.push({ center: [50, 50], diameter: 4, depth: 10, face: 'min' });
      const result = await rust(model);
      produced = true;
      return result;
    })).rejects.toThrow(/обратную проверку/iu);
    expect(produced).toBe(true);
  });

  it('сверяет подтверждённую глубину до фасада с допуском 0,001 мм', async () => {
    const { spec, scene } = revision();
    await expect(exportApprovalSketch({ spec: { ...spec, confirmedFrontDepth: 420.002 }, scene }, rust))
      .rejects.toThrow(/замер/iu);
  });

  it('показывает неполный предполагаемый габарит и отказывает при сдвиге относительно замера', async () => {
    const input = checkApproval({
      name: 'Пробный габарит', size: [130, 120, 120],
      parts: [{ id: 'shelf', name: 'Полка', material: 'oak', size: [120, 120, 120], center: [65, 60, 60] }],
    });
    const { report } = await exportApprovalSketch(input, rust);
    expect(report.dimensions.width).toBe(120);
    expect(report.warnings.join(' ')).toContain('часть заявленного габарита');
    await expect(exportApprovalSketch({ ...input, requirements: { width: 120 } }, rust).then(() => true))
      .rejects.toThrow(/задани/iu);
  });
});
