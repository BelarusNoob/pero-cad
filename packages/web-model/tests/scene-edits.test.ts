import { describe, expect, it } from 'vitest';
import { endpoint } from '../src/contours.js';
import { framePoint } from '../src/frames.js';
import { compileWebModel } from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { sceneEditSchema } from '../src/scene-edits-schema.js';
import { webSpecSchema, type Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const part = (id: string) => ({ kind: 'part' as const, id: id + '/panel' });
const group = (id: string) => ({ kind: 'group' as const, id });
const module = (id: string) => ({ kind: 'module' as const, id });
const planePanel = { plane: 'xy', uSize: 240, vSize: 150, thickness: 18, materialId: 'board-oak' };

function near(a: Vec3, b: Vec3) {
  for (let i = 0; i < 3; i++) expect(a[i]).toBeCloseTo(b[i], 7);
}

function styleSpec() {
  return webSpecSchema.parse({ version: 1, name: 'Разные поверхности',
    panels: [{ ...planePanel, id: 'face', name: 'Обрабатываемая' }, { ...planePanel, id: 'peer', name: 'Соседняя', x: 300 }],
    objectEdits: [
      { action: 'setAppearance', target: part('face'), color: '#EEDDDD', texture: { image: 'oak-veneer', rotationDeg: 45, scaleMm: 300 } },
      { action: 'setEdge', target: part('face'), selector: { kind: 'side', side: 'top' }, edge: { materialId: 'edge-oak', thickness: 1 } },
      { action: 'treatCorners', target: part('face'), corners: ['top-right'], treatment: 'round', size: 25 },
      { action: 'addHole', target: part('face'), hole: { name: 'Установочное отверстие', center: [100, 80], diameter: 5, depth: 12, face: 'max' } },
      { action: 'addMilling', target: part('face'), operation: { id: 'groove', name: 'Паз', face: 'max',
        path: [{ type: 'line', start: [35, 30], end: [200, 30] }], profile: [[-2, 0], [2, 0], [1, 2], [-1, 2]] } },
    ],
  });
}

describe('Редактирование сцены по стабильному идентификатору', () => {
  it('привязывает целую вложенную группу и сохраняет относительное размещение тел', () => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Произвольная сборка',
      groups: [{ id: 'node', name: 'Узел' }, { id: 'nested', name: 'Внутренний узел', parentId: 'node' }],
      panels: [
        { ...planePanel, id: 'board', name: 'Деталь узла', x: 10, y: 50, z: 20, groupId: 'nested', plane: 'xz', uSize: 200, vSize: 120 },
        { ...planePanel, id: 'reference', name: 'Опорная панель', x: 340, y: 10, z: 50, uSize: 60, vSize: 130, thickness: 16 },
      ],
      solids: [{ id: 'spacer', name: 'Втулка', materialId: 'metal-brass', groupId: 'nested', x: 108, y: 70, z: 120,
        geometry: { kind: 'revolution', height: 35, bottomRadius: 10, topRadius: 10 } }],
      objectEdits: [
        { action: 'translate', target: part('reference'), delta: [15, -5, 0] },
        { action: 'align', target: group('node'), axis: 'x', anchor: 'min', to: { target: part('reference'), anchor: 'max', offset: 20 } },
        { action: 'moveTo', target: part('reference'), anchor: 'center', point: [105, 0, 30] },
      ],
    });
    const serialized = JSON.stringify(spec);
    const scene = compileScene(spec);
    expect(scene.groups?.find((g) => g.id === 'node')?.translation).toEqual([425, 0, 0]);
    expect(scene.groups?.find((g) => g.id === 'nested')?.translation).toBeUndefined();
    expect(scene.panels.find((p) => p.id === 'board/panel')?.min).toEqual([435, 50, 20]);
    expect(scene.solids?.[0].frame.origin).toEqual([533, 70, 120]);
    expect(scene.panels.find((p) => p.id === 'reference/panel')?.min).toEqual([75, -65, 22]);
    expect(scene.bounds.min).toEqual([75, -65, 20]);
    expect(JSON.stringify(spec)).toBe(serialized);
    expect(compileScene(webSpecSchema.parse(JSON.parse(serialized)))).toEqual(scene);
  });

  it('поворачивает XZ-панель в мире с исходным положением кромки, выборки и канавки', () => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Технологическая панель',
      panels: [{ ...planePanel, id: 'deck', name: 'Панель', x: 10, y: 50, z: 20, plane: 'xz', uSize: 200, vSize: 120,
        holes: [{ center: [80, 65], diameter: 6, depth: 9, face: 'min' }],
        milling: [{ id: 'lane', name: 'Канавка', face: 'min', path: [{type:'line',start:[20,40],end:[175,40]}],
          profile: [[-3, 0], [4, 0], [2, 4], [-2, 4]] }] }],
      objectEdits: [
        { action: 'setEdge', target: part('deck'), selector: { kind: 'segment', segmentIndex: 0 }, edge: { materialId: 'edge-oak', thickness: 1 } },
        { action: 'rotate', target: part('deck'), axis: [1, 0, 0], angleDeg: 90, pivot: [0, 0, 0] },
      ],
    });
    const { scene, glb } = compileWebModel(spec);
    const p = scene.panels[0];
    expect(p.plane).toBe('xy');
    expect(p.frame).toBeDefined();
    near(p.min, [10, -140, 50]);
    near(p.max, [210, -20, 68]);
    near(framePoint(p.frame!, [...p.holes[0].center, 0]), [90, -85, 50]);
    expect(p.holes[0].face).toBe('min');
    expect(p.holes[0].depth).toBe(9);
    near(framePoint(p.frame!, [...endpoint(p.milling![0].path[0], false), 0]), [30, -60, 50]);
    expect(p.milling![0].profile).toEqual([[3, 0], [-4, 0], [-2, 4], [2, 4]]);
    near(framePoint(p.frame!, [...endpoint(p.contours![0][p.edges[0].segmentIndex], false), 0]), [10, -20, 50]);
    expect(glb.subarray(0, 4).toString()).toBe('glTF');
    if (hasB3dExporter) {
      const native = exportB3dForTest(scene).find((object) => child(object, 'Type').value === 4002)!;
      expect(child(native, 'Cuts').children).toHaveLength(2);
      expect(child(native, 'Butts').children).toHaveLength(1);
    }
  });

  it('поворачивает библиотечную сборку с обеими траекториями и отклоняет её пространственный наклон', () => {
    const source = { version: 1, name: 'Тумба в интерьере', assemblies: [
      { id: 'round', name: 'Тумба', template: 'round-drawer-430', configuration: 'open', handlePlacement: 'centered' },
    ] };
    const edit = { action: 'rotate', target: module('round'), axis: [0, 1, 0], angleDeg: 90, pivot: [0, 0, 0] };
    const scene = compileScene(webSpecSchema.parse({ ...source, objectEdits: [edit] }));
    const front = scene.panels.find((p) => p.id === 'round~fascia')!;
    expect(front.bend?.center[0]).toBeCloseTo(-80, 7);
    expect(front.bend?.center[1]).toBeCloseTo(0, 7);
    expect(front.bend?.startDegrees).toBeCloseTo(70, 7);
    expect(scene.panels).toHaveLength(42);
    expect(scene.solids).toHaveLength(38);
    const [drawer, intermediate] = scene.motions![0].tracks;
    expect(drawer.type).toBe('slide');
    expect(intermediate.type).toBe('slide');
    if (drawer.type === 'slide' && intermediate.type === 'slide') {
      near(drawer.offset, [-80, 0, 0]);
      near(intermediate.offset, [-40, 0, 0]);
      expect(drawer.partIds).toContain('round~handle.foot');
      expect(intermediate.partIds).toContain('round~rail_left_1.section0');
    }
    expect(() => compileScene(webSpecSchema.parse({ ...source, objectEdits: [{ ...edit, axis: [1, 0, 0] }] }))).toThrow(/вертикальной оси Y/);
    expect(() => compileScene(webSpecSchema.parse({ ...source, objectEdits: [
      { action: 'translate', target: {kind:'part',id:'round~handle.foot'}, delta: [4, 0, 0] },
    ] }))).toThrow(/связанной траектории/);
  });

  it('переносит ящик вместе с фасадом, ручкой и крепежом, сохраняя локальную присадку', () => {
    const original = webSpecSchema.parse({ version: 1, name: 'Тумба', assemblies: [
      { id: 'round', name: 'Тумба', template: 'round-drawer-430', configuration: 'open', handlePlacement: 'centered' },
    ] });
    const before = compileScene(original);
    const delta: Vec3 = [13, 7, -5];
    const edited = webSpecSchema.parse({ ...original, objectEdits: [
      { action: 'translate', target: group('round~drawer_group'), delta },
    ] });
    const after = compileScene(edited);
    const panel = (scene: typeof before, id: string) => scene.panels.find((p) => p.id === 'round~' + id)!;
    const body = (scene: typeof before, id: string) => scene.solids!.find((p) => p.id === 'round~' + id)!;
    const plus = (p: Vec3) => p.map((value, axis) => value + delta[axis]) as Vec3;
    const facade = panel(after, 'fascia');
    near(facade.min, plus(panel(before, 'fascia').min));
    expect(facade.bend!.center).toEqual([13, -85]);
    expect(facade.holes).toEqual(panel(before, 'fascia').holes);
    const foot = panel(after, 'handle.foot');
    near(foot.frame!.origin, plus(panel(before, 'handle.foot').frame!.origin));
    expect(foot.holes).toEqual(panel(before, 'handle.foot').holes);
    near(body(after, 'handle_bolt_8.shaft').frame.origin, plus(body(before, 'handle_bolt_8.shaft').frame.origin));
    expect(after.motions).toEqual(before.motions);
    expect(after.groups!.find((g) => g.id === 'round~drawer_group')!.translation).toEqual([13, 7, -85]);
    expect(after.groups!.find((g) => g.id === 'round~intermediate_group')!.translation).toEqual([0, 0, -40]);
    expect(() => compileScene(webSpecSchema.parse({ ...original, objectEdits: [
      { action: 'translate', target: { kind: 'part', id: facade.id }, delta },
    ] }))).toThrow(/связанной траектории/);
    expect(compileScene(original)).toEqual(before);
  });

  it('обновляет ось и опору поворотной группы и пересчитывает предупреждения', () => {
    const spec = webSpecSchema.parse({version:1,name:'Створка',groups:[{id:'gate',name:'Узел'}],
      panels:[{...planePanel,id:'one',name:'Панель',groupId:'gate'},{...planePanel,id:'two',name:'Опора',x:300,groupId:'gate'}],
      motions:[{id:'swing',label:'Поворот',kind:'door',tracks:[{type:'hinge',partIds:['one/panel','two/panel'],axis:[0,1,0],pivot:[0,20,0],angleDegrees:90}]}],
      objectEdits:[{action:'rotate',target:group('gate'),axis:[0,0,1],angleDeg:90,pivot:[0,0,0]},
        {action:'translate',target:group('gate'),delta:[50,0,0]}],
    });
    const t = compileScene(spec).motions![0].tracks[0];
    expect(t.type).toBe('hinge');
    if (t.type === 'hinge') {
      near(t.axis, [-1, 0, 0]);
      near(t.pivot, [30, 0, 0]);
      expect(t.angleDegrees).toBe(90);
    }
  });

  it('сохраняет разные материалы деталей и реальные контуры в GLB', () => {
    const { scene, glb } = compileWebModel(styleSpec());
    const [face, peer] = scene.panels;
    const variant = scene.materials.find((m) => m.id === face.materialId);
    expect(variant).toMatchObject({ baseMaterialId: 'board-oak', color: '#eedddd',
      texture: { image: 'oak-veneer', rotationDeg: 45, scaleMm: 300 } });
    expect(peer.materialId).toBe('board-oak');
    expect(face.contours?.[0].some((s) => s.type === 'arc')).toBe(true);
    expect(face.holes).toHaveLength(1);
    expect(face.milling).toHaveLength(1);
    expect(face.edges).toHaveLength(1);
    const doc = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    expect(doc.nodes.some((node: { extras?: { partId?: string; materialId?: string } }) =>
      node.extras?.partId === 'face/panel' && node.extras?.materialId === face.materialId)).toBe(true);
    expect(sceneEditSchema.safeParse({action:'setAppearance',target:part('face'),texture:{image:'https://example.com/a.png'}}).success).toBe(false);
    expect(() => compileScene(webSpecSchema.parse({...styleSpec(),objectEdits:[
      {action:'setAppearance',target:part('face'),texture:{image:'unknown-asset'}},
    ]}))).toThrow(/Текстура отсутствует/);
  });

  it.skipIf(!hasB3dExporter)('записывает фактическую панель и изолированное имя материала в B3D', () => {
    const scene = compileScene(styleSpec());
    const [face, peer] = exportB3dForTest(scene).filter((object) => child(object, 'Type').value === 4002);
    expect(child(face,'Type').value).toBe(4002);
    expect(child(face,'Butts').children).toHaveLength(1);
    expect(child(face,'Cuts').children).toHaveLength(2);
    const variant = scene.materials.find((m) => m.id === scene.panels[0].materialId)!;
    expect(child(face,'Mat').value).toBe(`${variant.name} [${variant.id}]`);
    expect(child(peer,'Mat').value).toBe(variant.name);
    const props = Object.fromEntries(child(child(face,'Params'),'User').children.map((v) => [child(v,'Name').value,child(v,'Value').value]));
    expect(props).toMatchObject({ PERO_MATERIAL_BASE_ID:'board-oak', PERO_MATERIAL_BASE_NAME:variant.name,
      PERO_TEXTURE_IMAGE:'oak-veneer', PERO_TEXTURE_ROTATION_DEG:'45', PERO_TEXTURE_SCALE_MM:'300' });
  });
});
