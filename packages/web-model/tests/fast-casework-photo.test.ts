import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework, reconcilePhotoCaseworkLayout } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const height = (part: { min: number[]; max: number[] }) => part.max[1] - part.min[1];
const gltf = (glb: Buffer) => JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));

it('сохраняет разноразмерные фасады, деревянное обрамление и четыре отдельные коробки по протяжённым фото-швам', async () => {
  const image = await sharp(Buffer.from(`<svg width="600" height="680"><rect width="600" height="680" fill="#ddd8d2"/>
    <rect x="112" y="220" width="365" height="382" fill="#785842"/>
    <rect x="136" y="237" width="315" height="51" fill="#af8465"/>
    <rect x="136" y="291" width="315" height="72" fill="#ad8262"/>
    <rect x="136" y="366" width="315" height="97" fill="#b18666"/>
    <rect x="136" y="466" width="315" height="136" fill="#aa7c5a"/></svg>`)).png().toBuffer();
  const layout: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{
    id: 'dresser', kind: 'cabinet', bbox: [187, 324, 794, 885], dimensions: { widthMm: 720, heightMm: 795, depthMm: 420 },
    faces: [{ kind: 'drawer', bbox: [190, 327, 791, 885], count: 4, repeat: 'y' }],
  }] };
  const refined = await refineFacadeLayout(layout, image, [], []);
  expect(refined.blocks[0].faces).toHaveLength(4);
  const brief = 'Корпус ЛДСП Кроноспан. Фасады шпон дуба, цвет под ЛДСП Эггер Дуб Каселла. Выдвижные ящики: 4 шт — BLUM тандем.';
  const result = compileFastCasework({ layout: refined, brief });
  const { scene, glb, estimate } = compileWebModel(result.spec);
  const fronts = scene.panels.filter(part => part.role === 'drawer-front').sort((a, b) => b.min[1] - a.min[1]);
  expect(fronts).toHaveLength(4);
  expect(fronts.every(part => part.materialId === 'front-oak-veneer-19' && !part.milling?.length)).toBe(true);
  expect(fronts.slice(1).every((part, i) => height(part) > height(fronts[i]))).toBe(true);
  expect(scene.panels.filter(part => part.role === 'fixed-fascia')).toHaveLength(3);
  expect(scene.panels.filter(part => part.role === 'partition')).toHaveLength(0);
  expect(scene.motions).toHaveLength(4);
  expect(scene.motions?.every(move => move.tracks[0].type === 'slide' && move.tracks[0].partIds.length === 6)).toBe(true);
  expect(scene.groups?.filter(group => group.properties?.PERO_HARDWARE_BRAND === 'BLUM TANDEM')).toHaveLength(4);
  const runners=estimate.groups.find(group=>group.id==='hardware')?.items.filter(item=>item.name.includes('BLUM TANDEM'));
  expect(runners).toEqual([expect.objectContaining({quantity:4,unitPrice:null,amount:null})]);
  expect(runners?.[0].sku).toBeUndefined();
  expect(result.text).toContain('Эггер Дуб Каселла');
  expect(gltf(glb).nodes.filter((node: { extras?: { role?: string } }) => node.extras?.role === 'drawer-front')).toHaveLength(4);
  if (hasB3dExporter) {
    const native = exportB3dForTest(scene);
    expect(native.filter(object => object.children.some(n => n.name === 'Objs') && /Ящик/u.test(String(child(object, 'Name')?.value)))).toHaveLength(4);
  }
});

function nicheLayout(yaw: 0 | 90 | 180 = 0): FastPerception {
  const parentId = 'entry';
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: parentId, kind: 'cabinet',
    bbox: [100, 80, 940, 920], dimensions: { widthMm: 1540, heightMm: 2280, depthMm: 490, yaw }, faces: [
      { kind: 'door', bbox: [100, 80, 643, 920], count: 2, repeat: 'x', pull: { kind: 'recessed', bbox: [360, 649, 370, 910] } },
      { kind: 'open', bbox: [643, 100, 940, 586] }, { kind: 'open', bbox: [643, 586, 940, 789] },
      { kind: 'drawer', bbox: [643, 819, 940, 920], pull: { kind: 'push' } },
    ] }], accessories: [
      { id: 'top-hooks', parentId, kind: 'hooks', bbox: [660, 237, 916, 259], count: 3 },
      { id: 'low-hooks', parentId, kind: 'hooks', bbox: [729, 328, 853, 354], count: 2 },
      { id: 'niche-light', parentId, kind: 'light', bbox: [655, 584, 925, 589] },
      { id: 'niche-shelf', parentId, kind: 'shelf', bbox: [645, 654, 933, 662], depthMm: 155 },
      { id: 'cushion', parentId, kind: 'seat', bbox: [642, 790, 930, 817] },
    ],
  };
}

const nicheBrief = 'Корпус из ЛДСП. Фасады окрашены в эмаль по RAL, открытая часть — шпон дуба. Ручки фрезерованные и открывание от нажатия. Петли BLUM. Выдвижные ящики: 1 шт — BOYARD СТАРТ. LED 3000 К.';

it.each([0, 90, 180] as const)('компилирует открытую нишу и фрезерованные фасады при повороте корпуса %s°', yaw => {
  const result = compileFastCasework({ layout: nicheLayout(yaw), brief: nicheBrief });
  const { scene, glb } = compileWebModel(result.spec);
  expect(result.unresolved).toEqual([]);
  const fronts = scene.panels.filter(part => part.role === 'front');
  expect(fronts).toHaveLength(2);
  expect(fronts.every(part => part.materialId === 'front-enamel-ivory')).toBe(true);
  expect(fronts.every(part => part.milling?.length === 1 && part.milling[0].profile.some(([, depth]) => depth === 8))).toBe(true);
  const side = yaw === 180 ? 'max' : 'min';
  expect(fronts.map(part => part.milling?.[0].face)).toEqual([side, side]);
  expect(scene.panels.filter(part => part.role === 'drawer-front').map(part => part.materialId)).toEqual(['front-oak-veneer-19']);
  expect(scene.panels.find(part => part.name === 'Отделка открытой ниши')?.materialId).toBe('front-oak-veneer-19');
  expect(scene.panels.find(part => part.name === 'Полка открытой ниши')?.materialId).toBe('front-oak-veneer-19');
  expect(scene.solids?.filter(part => part.name.startsWith('Крючок '))).toHaveLength(5);
  expect(scene.solids?.filter(part => part.role === 'seat')).toHaveLength(1);
  expect(scene.solids?.filter(part => part.role === 'handle')).toHaveLength(0);
  const lighting = scene.solids?.filter(part => part.role === 'lighting');
  expect(lighting).toHaveLength(1);
  expect(lighting?.[0].name).toContain('3000 K');
  expect(gltf(glb).extensions.KHR_lights_punctual.lights.length).toBeGreaterThan(0);
  expect(scene.groups?.filter(group => group.properties?.PERO_HARDWARE_BRAND === 'BLUM')).toHaveLength(2);
  expect(scene.groups?.find(group => group.properties?.PERO_HARDWARE_BRAND === 'BOYARD СТАРТ')?.properties?.PERO_OPENING_METHOD).toBe('Открывание нажатием');
  if (hasB3dExporter) {
    const native = exportB3dForTest(scene);
    expect(native.filter(object => child(object, 'Cuts')?.children.length > 0)).toHaveLength(2);
  }
});

it('разрешает конфликт полки с размеченным ящиком до карточки, сохраняя неподтверждённый второй ящик для сверки', () => {
  const layout = nicheLayout();
  const block = layout.blocks[0], shelf = layout.accessories.find(item => item.kind === 'shelf')!;
  block.faces.push({ kind: 'drawer', bbox: [...shelf.bbox] });
  const drawer = block.faces.find(face => face.kind === 'drawer')!;
  drawer.bbox[1] = 740;
  const repaired = reconcilePhotoCaseworkLayout(layout, nicheBrief);
  const drawerFaces = repaired.blocks[0].faces.filter(face => face.kind === 'drawer');
  expect(drawerFaces).toHaveLength(1);
  expect(drawerFaces[0].bbox[1]).toBe(817);
  expect(reconcilePhotoCaseworkLayout(repaired, nicheBrief)).toEqual(repaired);
  const { scene } = compileWebModel(compileFastCasework({ layout: repaired, brief: nicheBrief }).spec);
  expect(scene.panels.some(part => part.name === 'Полка открытой ниши')).toBe(true);
  expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(1);
  block.faces.at(-1)!.bbox = [650, 705, 928, 738];
  expect(() => reconcilePhotoCaseworkLayout(layout, nicheBrief)).toThrow(/В ТЗ 1 выдвижных ящиков, на разметке 2/u);
});

it('не считает само сиденье вторым ящиком при точном ТЗ и отдельном фасаде ниже', () => {
  const layout = nicheLayout();
  const block=layout.blocks[0], seat=layout.accessories.find(item=>item.kind==='seat')!;
  const wronglyNamed={kind:'drawer' as const,bbox:[643,775,940,817] as [number,number,number,number]};
  block.faces.push(wronglyNamed);
  const cleaned=reconcilePhotoCaseworkLayout(layout,nicheBrief);
  expect(cleaned.blocks[0].faces.filter(face=>face.kind==='drawer')).toHaveLength(1);
  expect(cleaned.accessories.find(item=>item.kind==='seat')?.bbox).toEqual(seat.bbox);
  const result=compileWebModel(compileFastCasework({layout:cleaned,brief:nicheBrief}).spec);
  expect(result.scene.solids?.filter(part=>part.role==='seat')).toHaveLength(1);
  expect(result.scene.motions?.filter(motion=>motion.kind==='drawer')).toHaveLength(1);
  wronglyNamed.bbox[3]=793;
  expect(()=>reconcilePhotoCaseworkLayout(layout,nicheBrief)).toThrow(/на разметке 2/u);
});

it('считает видимую облицовку продольной частью открытой зоны и не превращает полосу пола в шкафную деталь',()=>{
  const layout=nicheLayout(), block=layout.blocks[0];
  Object.assign(block.faces[1],{kind:'fixed',basis:'Открытая секция с крючками на задней облицовке'});
  const [left, ,right,bottom]=block.bbox;
  block.mounting={support:'unknown',floorBand:[left,bottom,right,Math.min(1000,bottom+41)]};
  layout.accessories.push({id:'floor',parentId:block.id,kind:'panel',bbox:[left,bottom-2,right,Math.min(1000,bottom+31)]});
  const refined=reconcilePhotoCaseworkLayout(layout,nicheBrief);
  expect(refined.blocks[0].faces.find(item=>item.basis)?.kind).toBe('open');
  expect(refined.accessories.some(item=>item.id==='floor')).toBe(false);
  layout.accessories.at(-1)!.depthMm=16;
  expect(reconcilePhotoCaseworkLayout(layout,nicheBrief).accessories.some(item=>item.id==='floor')).toBe(true);
});

it('сохраняет соседство высоких дверей и ниши при небольших пересечениях разметки обеих осей', () => {
  const layout = nicheLayout();
  const [doors, upper, lower, drawer] = layout.blocks[0].faces;
  doors.bbox[2] = 670;
  upper.bbox[0] = 618;
  lower.bbox[0] = 613;
  lower.bbox[3] = 850;
  drawer.bbox[0] = 635;
  const { scene } = compileWebModel(compileFastCasework({ layout, brief: nicheBrief }).spec);
  const lastDoor = scene.panels.filter(part => part.role === 'front').at(-1)!;
  const movingDrawer = scene.panels.find(part => part.role === 'drawer-front')!;
  expect(lastDoor.max[0]).toBeLessThan(movingDrawer.min[0]);
  expect(scene.panels.some(part => part.name === 'Полка открытой ниши')).toBe(true);
  expect(scene.motions?.map(motion => motion.kind)).toEqual(['door', 'door', 'drawer']);
});

it.each([
  { kind: 'короткая отметка в центре фасада', bbox: [234, 700, 236, 702], centered: true },
  { kind: 'горизонтальный выброс за пределы створки', bbox: [927, 610, 937, 860], centered: false },
  { kind: 'чрезмерно длинная линия', bbox: [355, 2, 360, 998], centered: false },
] as const)('по фото строит пригодный захват и сохраняет оба фасада, случай $kind', ({ bbox, centered }) => {
  const layout = nicheLayout();
  layout.blocks[0].faces[0].pull = { kind: 'recessed', bbox: [...bbox] };
  const { scene } = compileWebModel(compileFastCasework({ layout, brief: nicheBrief }).spec);
  const doors = scene.panels.filter(p => p.role === 'front');
  expect(doors).toHaveLength(2);
  for (const door of doors) {
    const op = door.milling?.[0];
    expect(op).toBeDefined();
    const path = op!.path[0];
    if (path.type !== 'line') throw new Error('Expected straight groove');
    const [width, panelHeight] = [door.max[0] - door.min[0], door.max[1] - door.min[1]];
    const mouth = Math.max(...op!.profile.map(pt => pt[0])) - Math.min(...op!.profile.map(pt => pt[0]));
    expect(mouth).toBeGreaterThanOrEqual(6);
    expect(path.start[0] - mouth / 2).toBeGreaterThanOrEqual(2 - .000001);
    expect(path.start[0] + mouth / 2).toBeLessThanOrEqual(width - 2 + .000001);
    expect(path.end[1] - path.start[1]).toBeGreaterThanOrEqual(16);
    expect(path.start[1]).toBeGreaterThanOrEqual(2 - .000001);
    expect(path.end[1]).toBeLessThanOrEqual(panelHeight - 2 + .000001);
    if (centered) expect(path.start[0]).toBeCloseTo(width / 2, 5);
  }
});

it('сохраняет прямо заданные ширину, длину и глубину фрезеровки и объясняет несовместимость', () => {
  const layout = nicheLayout();
  const measured = nicheBrief + ' Фрезерованные ручки: длина 132 мм, ширина 10 мм, глубина 6 мм.';
  const { scene } = compileWebModel(compileFastCasework({ layout, brief: measured }).spec);
  expect(scene.bounds.max).toEqual([1540, 2280, 490]);
  for (const door of scene.panels.filter(p => p.role === 'front')) {
    const op = door.milling![0], line = op.path[0];
    if (line.type !== 'line') throw new Error('Expected straight groove');
    expect(line.end[1] - line.start[1]).toBeCloseTo(132, 7);
    expect(Math.max(...op.profile.map(([x]) => x)) - Math.min(...op.profile.map(([x]) => x))).toBe(10);
    expect(Math.max(...op.profile.map(([, depth]) => depth))).toBe(6);
  }
  const oversized = measured.replace('132 мм', '2700 мм');
  expect(() => compileFastCasework({ layout, brief: oversized })).toThrow(/заданн.*не помещается.*Доступные длина × ширина × глубина/u);
});

it('сохраняет малые фасады с честной оговоркой для оценочного паза и отвергает несовместимый точный паз', () => {
  const fixture = { name: 'Корпус с малыми створками', blocks: [{ id: 'narrow', name: 'Корпус', width: 120, height: 440, depth: 280,
    bays: [{ id: 'bank', name: 'Отсек', width: 120, zones: [{ id: 'one', name: 'Зона', height: 440,
      front: { kind: 'doors', count: 12, pull: { kind: 'recessed', length: 90, width: 10, projection: 6 } } }] }] }] };
  expect(() => buildStorageComposition(fixture)).toThrow(/не помещается.*Доступные длина × ширина × глубина/u);
  const pull = fixture.blocks[0].bays[0].zones[0].front.pull;
  Object.assign(pull, { estimatedDimensions: ['length', 'width', 'depth'] });
  const result = buildStorageComposition(fixture);
  expect(result.spec.panels.filter(p => p.role === 'front')).toHaveLength(12);
  expect(result.spec.panels.some(p => p.milling?.length)).toBe(false);
  expect(result.spec.assumptions.join(' ')).toContain('Деталей без эскизного захвата — 12');
});
