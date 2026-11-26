import { describe, expect, it } from 'vitest';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { frontMilling } from '../src/milling.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

it('сохраняет пустую сборочную группу без запрещённого glTF поля children', () => {
  const scene=compileScene(webSpecSchema.parse({version:1,name:'Тумба',modules:[{id:'body',name:'Тумба',width:420,height:640,depth:510}],
    groups:[{id:'inside',moduleId:'body',name:'Отделения'}]}));
  const glb=Buffer.from(makeGlb(scene));
  const content=JSON.parse(glb.subarray(20,20+glb.readUInt32LE(12)).toString('utf8'));
  const group=content.nodes.find((node:{extras?:{groupId?:string}})=>node.extras?.groupId==='inside');
  expect(group).toMatchObject({name:'Отделения',extras:{moduleId:'body',groupId:'inside'}});
  expect(group).not.toHaveProperty('children');
  expect(content.nodes[0].children).toContain(content.nodes.indexOf(group));
  verifyGlbParts(glb,scene);
});

const fixture = () => compileScene(webSpecSchema.parse({
  version: 1, name: 'Два фасада с обработкой',
  panels: [0, 310].map((x, i) => ({
    id: 'front-' + i, name: 'Фасад ' + (i + 1), plane: 'xy', x, y: 800,
    materialId: 'front-sage', role: 'drawer-front', uSize: 300, vSize: 220, thickness: 22,
    milling: frontMilling({ count: 3, inset: 20, spacing: 18, cornerRadius: 7, face: 'min',
      profile: [[-5, 0], [-3, 1.2], [-1.5, 1.2], [2, 3.2], [4, 3.2], [5, 0]] }, 300, 220, 22, 'Фасад'),
  })),
}));

describe('Чтение сечений и позиций в полученном GLB', () => {
  it('находит выборки на обоих фасадах в данных вершин', () => {
    const scene = fixture();
    expect(() => verifyGlbParts(makeGlb(scene), scene)).not.toThrow();
  });

  it('отклоняет отсутствующий пояс и визуально похожее мелкое сечение', () => {
    const scene = fixture(), removed = structuredClone(scene), reduced = structuredClone(scene);
    removed.panels[1].milling!.pop();
    for (const point of reduced.panels[0].milling![1].profile) point[1] *= .5;
    expect(() => verifyGlbParts(makeGlb(removed), scene)).toThrow(/Сечение обработки/u);
    expect(() => verifyGlbParts(makeGlb(reduced), scene)).toThrow(/Сечение обработки/u);
  });

  it('проверяет отображаемый цвет при сохранённом имени материала', () => {
    const scene = fixture(), wrong = structuredClone(scene);
    wrong.materials.find(part => part.id === scene.panels[0].materialId)!.color = '#203050';
    expect(() => verifyGlbParts(makeGlb(wrong), scene)).toThrow(/фактическая окраска/u);
  });

  it('отклоняет смещённое уникальное тело и подмену внешних габаритов фасонной детали', () => {
    const sculpted = (height: number, x: number, radius: number) => compileScene(webSpecSchema.parse({
      version: 1, name: 'Криволинейный узел',
      panels: [{ id: 'inner', name: 'Вкладыш', plane: 'xy', uSize: 130, vSize: 100, thickness: 18, outline: 'custom',
        materialId: 'board-oak', contours: [[{ type: 'circle', center: [60, 47], radius }]] }],
      solids: [{ id: 'cone', name: 'Коническая опора', materialId: 'board-oak', x, z: 300,
        rotation: [.33, 0, 0, .944], geometry: { kind: 'revolution', height, bottomRadius: 14, topRadius: 26 } }],
    }));
    const scene = sculpted(110, 200, 35), glb = makeGlb(scene);
    expect(() => verifyGlbParts(glb, scene)).not.toThrow();
    expect(() => verifyGlbParts(makeGlb(sculpted(110, 207, 35)), scene)).toThrow(/габариты детали «cone\/solid»/u);
    expect(() => verifyGlbParts(makeGlb(sculpted(104, 200, 35)), scene)).toThrow(/габариты детали «cone\/solid»/u);
    expect(() => verifyGlbParts(makeGlb(sculpted(110, 200, 34)), scene)).toThrow(/габариты детали «inner\/panel»/u);
  });

  it('измеряет выдвижение по вершинам обоих фасадов, выбранных независимо', () => {
    const scene = fixture(), [first, second] = scene.panels;
    scene.motions = [
      { id: 'a', label: 'Левый', kind: 'drawer', base: 0, tracks: [{ type: 'slide', partIds: [first.id], offset: [0, 0, -220] }] },
      { id: 'b', label: 'Правый', kind: 'drawer', base: 0, tracks: [{ type: 'slide', partIds: [second.id], offset: [0, 0, -220] }] },
    ];
    const glb = makeGlb(scene);
    const probe = (motion?: string) => {
      const points = new Map<string, number>();
      for (const { partId, triangle } of readGlbTriangles(glb, scene, motion ? new Map([[motion, 1]]) : undefined)) {
        if (partId) points.set(partId, Math.min(points.get(partId) ?? Infinity, ...triangle.map(point => point[2])));
      }
      return points;
    };
    const closed = probe();
    for (const [motion, moving, fixed] of [['a', first, second], ['b', second, first]] as const) {
      const opened = probe(motion);
      expect(opened.get(moving.id)! - closed.get(moving.id)!).toBeCloseTo(-220, 5);
      expect(opened.get(fixed.id)!).toBeCloseTo(closed.get(fixed.id)!, 5);
    }
    scene.motions[0].tracks[0].partIds = ['missing-facade'];
    expect(() => verifyGlbParts(glb, scene)).toThrow(/деталь траектории/u);
  });
});

describe.skipIf(!hasB3dExporter)('Независимое чтение файла B3D', () => {
  it('видит все операции на обоих фасадах', () => {
    const scene = fixture();
    expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
  });

  it('отклоняет исчезновение пояса при тех же деталях и габарите', () => {
    const scene = fixture(), damaged = structuredClone(scene);
    damaged.panels[1].milling!.pop();
    expect(() => verifyB3dParts(exportB3dBytesForTest(damaged), scene)).toThrow(/потеряна фрезеровка/u);
  });

  it('отклоняет замену сечения и перенос траектории', () => {
    const scene = fixture(), shallow = structuredClone(scene), moved = structuredClone(scene);
    for (const point of shallow.panels[1].milling![1].profile) point[1] *= .7;
    for (const segment of moved.panels[1].milling![1].path) {
      if (segment.type !== 'circle') { segment.start[0] += 4; segment.end[0] += 4; }
      if (segment.type !== 'line') segment.center[0] += 4;
    }
    expect(() => verifyB3dParts(exportB3dBytesForTest(shallow), scene)).toThrow(/изменилось сечение/u);
    expect(() => verifyB3dParts(exportB3dBytesForTest(moved), scene)).toThrow(/изменилась траектория/u);
  });

  it('отклоняет подмену материала и мирового положения, сохраняя идентификаторы', () => {
    const scene = fixture(), repainted = structuredClone(scene), moved = structuredClone(scene);
    const alternate = { ...scene.materials[0], id: 'altered', name: 'Другая отделка' };
    repainted.materials.push(alternate);
    repainted.panels[1].materialId = alternate.id;
    moved.panels[1].min[1] += 8;
    moved.panels[1].max[1] += 8;
    expect(() => verifyB3dParts(exportB3dBytesForTest(repainted), scene)).toThrow(/изменился материал/u);
    expect(() => verifyB3dParts(exportB3dBytesForTest(moved), scene)).toThrow(/изменился внешний контур/u);
  });

  it('читает фактическую кромку на нужной стороне после разворота контура XZ', () => {
    const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Полка', panels: [{ id: 'shelf',
      name: 'Полка', plane: 'xz', uSize: 360, vSize: 250, thickness: 18, materialId: 'board-oak',
      band: true, edgeMaterial: 'edge-oak-2' }] }));
    scene.panels[0].edges = scene.panels[0].edges.slice(0, 1);
    const relocated = structuredClone(scene), thinner = structuredClone(scene);
    relocated.panels[0].edges[0].segmentIndex = 2;
    thinner.panels[0].edges[0].thickness = 1;
    expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
    expect(() => verifyB3dParts(exportB3dBytesForTest(relocated), scene)).toThrow(/кромка перенесена/u);
    expect(() => verifyB3dParts(exportB3dBytesForTest(thinner), scene)).toThrow(/размер кромки/u);
  });
});
