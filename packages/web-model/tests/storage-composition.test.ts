import { describe, expect, it } from 'vitest';
import { compileWebModel } from '../src/index.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import type { Scene, Vec3 } from '../src/spec.js';

const board = 'board-egger-u702-st9-16';
const exterior = 'board-egger-h3157-st12-16';
const mirror = 'front-mirror-silver-4';
const size = ({ min, max }: { min: Vec3; max: Vec3 }) => max.map((value, i) => Math.round((value - min[i]) * 1_000) / 1_000);

function cabinet(id: string, width: number, height: number, depth = 500) {
  return { id, name: id, width, height, depth,
    bays: [{ id: 'single', name: 'Отсек', width, zones: [{ id: 'full', name: 'Зона', height }] }],
  };
}

function fixture() {
  return {
    name: 'Модульная гардеробная',
    finishes: { boardMaterial: board, frontMaterial: board, exteriorMaterial: exterior, plinthMaterial: exterior },
    blocks: [
      { id: 'tower', name: 'Шкафная секция', width: 1000, height: 2200, depth: 540, plinth: 80,
        bays: [
          { id: 'large', name: 'Широкий отсек', width: 600, zones: [
            { id: 'shoe', name: 'Обувное отделение', height: 400, front: { kind: 'flap', hinge: 'bottom' } },
            { id: 'coats', name: 'Одежда', height: 1400, shelves: [800], rods: [{ y: 1120 }],
              front: { kind: 'mirror', count: 2, mirrorMaterialId: mirror, pull: { kind: 'edge', length: 590 } } },
          ] },
          { id: 'narrow', name: 'Узкий отсек', width: 400, zones: [
            { id: 'equipment', name: 'Хранение', height: 1800, shelves: 3 },
          ] },
        ],
        topTier: { id: 'loft', name: 'Общий верх', height: 320, shelves: 1, front: { kind: 'doors', count: 2 } },
      },
      { id: 'seat', name: 'Низкая тумба', width: 900, height: 470, depth: 540, plinth: 80,
        bays: [{ id: 'single', name: 'Тумба', width: 900,
          zones: [{ id: 'box', name: 'Выдвижной отсек', height: 390, front: { kind: 'drawers', travel: 250 } }] }],
      },
    ],
    sharedPlinths: [{ id: 'base', name: 'Общий цоколь', blockIds: ['tower', 'seat'] }],
    wallPanels: [
      { id: 'slatted', name: 'Открытая настенная панель', x: 1000, y: 470, z: 524, width: 565, height: 1280,
        materialId: board, slats: { count: 9, width: 18, projection: 12, materialId: exterior },
        hookRows: [{ count: 3, x: 35, width: 355, y: 770, hookWidth: 26,
          mountRail: { height: 28, thickness: 12, materialId: exterior } }],
        shelves: [{ id: 'upper', name: 'Полка над крючками', width: 530, depth: 205, thickness: 23, x: 0, y: 1010,
          materialId: exterior }],
      },
      { id: 'wall-mirror', name: 'Отдельное зеркало', x: 1600, y: 550, z: 520, width: 290, height: 1120,
        materialId: mirror, backingMaterialId: board },
    ],
  };
}

function findById(scene: Scene, suffix: string) {
  const part = scene.panels.find(panel => panel.id.endsWith(suffix));
  expect(part, suffix).toBeDefined();
  return part!;
}

describe('Параметрическая мебель из блоков и отделений', () => {
  it('компилирует корпуса, общую антресоль, подложки зеркал, настоящий ящик и открытый стеновой участок', () => {
    const { spec } = buildStorageComposition(fixture());
    const { scene, glb, estimate } = compileWebModel(spec);
    expect(spec.modules.map(({ id, x, width, height, depth }) => [id, x, width, height, depth]))
      .toEqual([['tower', 0, 1000, 2200, 540], ['seat', 1000, 900, 470, 540]]);
    expect(estimate.partCount).toBe(scene.panels.length + (scene.solids?.length ?? 0));
    expect(glb.subarray(0, 4).toString()).toBe('glTF');
    expect(scene.panels.filter(p => p.role === 'shelf')).toHaveLength(6);
    expect(scene.panels.filter(p => p.id.includes('-slat-'))).toHaveLength(9);
    const hookParts = scene.solids!.filter(solid => solid.name.startsWith('Крючок'));
    expect(hookParts).toHaveLength(3);
    for (const hook of hookParts) {
      expect(hook.min[0]).toBeGreaterThanOrEqual(1035 - 0.01);
      expect(hook.max[0]).toBeLessThanOrEqual(1390 + 0.01);
    }
    expect(scene.solids!.filter(solid => solid.name.startsWith('Штанга'))).toHaveLength(1);
    const mirrorLeaves = scene.panels.filter(p => p.role === 'front' && p.materialId === mirror);
    expect(mirrorLeaves).toHaveLength(2);
    for (const leaf of mirrorLeaves) {
      expect(size(leaf)[2]).toBe(4);
      const group = scene.panels.filter(p => p.groupId === leaf.groupId);
      const backing = group.find(p => p.id.endsWith('-backing/panel'));
      expect(backing?.materialId).toBe(board);
      expect(size(backing!)[2]).toBe(16);
      expect(backing!.min[2]).toBe(leaf.max[2]);
      const pull = scene.solids!.find(p => p.groupId === leaf.groupId && p.role === 'handle');
      expect(size(pull!)[1]).toBe(590);
      const track = scene.motions!.find(motion => motion.tracks.some(track => track.partIds.includes(leaf.id)))!.tracks[0];
      expect(track.partIds).toEqual([leaf.id, backing!.id, pull!.id]);
    }
    const fixedMirror = findById(scene, 'wall-mirror/panel');
    expect(fixedMirror).toMatchObject({ role: 'fixed-fascia', materialId: mirror });
    expect(size(fixedMirror)).toEqual([290, 1120, 4]);
    expect(size(findById(scene, 'slatted-wall-shelf-upper/panel'))).toEqual([530, 23, 205]);
    const flap = scene.motions!.find(item => item.label.startsWith('Откидной фасад'))!.tracks[0];
    expect(flap).toMatchObject({ type: 'hinge', axis: [1, 0, 0], angleDegrees: -90 });
    const drawer = scene.motions!.find(item => item.kind === 'drawer')!.tracks[0];
    expect(drawer).toMatchObject({ type: 'slide', offset: [0, 0, -250] });
    expect(drawer.partIds).toHaveLength(6);
    expect(scene.panels.filter(p => p.role === 'drawer-front')).toHaveLength(1);
    expect(size(findById(scene, 'base/run'))).toEqual([1900, 80, 16]);
    expect(findById(scene, 'base/run').materialId).toBe(exterior);
    expect(findById(scene, 'tower/side-r').materialId).toBe(exterior);
    expect(findById(scene, 'seat/top').max[1]).toBe(470);
    expect(size(findById(scene, 'tower-top-tier-divider/panel'))[0]).toBe(968);
    const upper = scene.panels.filter(p => p.id.startsWith('tower-top-tier-loft') && p.role === 'front');
    expect(upper.map(p => size(p)[0])).toEqual([496, 496]);
  });

  it('уважает явную высоту антресоли и не перемещает её вслед за напольными блоками', () => {
    const input = {
      name: 'Три уровня',
      blocks: [cabinet('left', 650, 820), cabinet('right', 430, 820), { ...cabinet('top', 1080, 300), y: 820 }],
    };
    const { spec } = buildStorageComposition(input);
    expect(spec.modules.map(({ x, y }) => [x, y])).toEqual([[0, 0], [650, 0], [0, 820]]);
    expect(compileWebModel(spec).scene.bounds).toEqual({ min: [0, 0, 0], max: [1080, 1120, 500] });
  });

  it('соблюдает поворот и держит опору крючка на рейке с меньшей шириной', () => {
    const input = {
      name: 'Повернутая стеновая панель',
      blocks: [{ ...cabinet('turned', 700, 1100), yaw: 90, x: 1800 }],
      wallPanels: [{ id: 'turnwall', name: 'Панель', x: -1000, yaw: 270, width: 500, height: 750, materialId: board,
        slats: { count: 7, width: 15, projection: 10, materialId: exterior },
        hookRows: [{ count: 2, y: 150, hookWidth: 30 }],
      }],
    };
    const { scene } = compileWebModel(buildStorageComposition(input).spec);
    const hooks = scene.solids!.filter(part => part.name.startsWith('Крючок'));
    expect(hooks).toHaveLength(2);
    expect(hooks.map(part => size(part)[2])).toEqual([30, 30]);
    expect(findById(scene, 'turnwall/panel').plane).toBe('yz');
  });

  it('сохраняет несколько независимых откидных фасадов в одной широкой зоне', () => {
    const top = cabinet('upper', 900, 400);
    const bay = top.bays[0];
    const { scene } = compileWebModel(buildStorageComposition({ name: 'Антресоль',
      blocks: [{ ...top, bays: [{ ...bay, zones: [{
        ...bay.zones[0], front: { kind: 'flap', count: 3, hinge: 'top' },
      }] }] }],
    }).spec);
    expect(scene.panels.filter(panel => panel.role === 'front').map(panel => size(panel)[0])).toEqual([296, 296, 296]);
    expect(scene.motions).toHaveLength(3);
    expect(scene.motions!.map(motion => motion.tracks[0])).toMatchObject([2, 302, 602].map(x => ({
      type: 'hinge', axis: [1, 0, 0], pivot: [x, 398, 0], angleDegrees: 90, partIds: [expect.any(String)],
    })));
  });

  it.each([245, 375])('сдвигает только видимый шов антресоли для полотна %s мм', frontHeight => {
    const block = {
      id: 'high', name: 'Высокий шкаф', width: 1040, height: 1880, depth: 540, plinth: 60,
      finishes: { boardMaterial: board, frontMaterial: exterior },
      bays: [
        { id: 'wide', name: 'Гардероб', width: 600,
          front: { kind: 'mirror', mirrorMaterialId: mirror, pull: { kind: 'edge', length: 620, bottomOffset: 210 } },
          zones: [
            { id: 'drawer', name: 'Внутренний ящик', height: 300, front: { kind: 'drawers', travel: 220 } },
            { id: 'clothes', name: 'Одежда за дверью', height: 1210, shelves: [280], rods: [{ y: 820 }] },
          ],
        },
        { id: 'narrow', name: 'Открытая и закрытая зоны', width: 440, zones: [
          { id: 'open', name: 'Открытый отсек', height: 500, shelves: 1 },
          { id: 'door', name: 'Верхняя дверь', height: 1010, front: { kind: 'doors', pull: { kind: 'bar', length: 180 } } },
        ] },
      ],
      topTier: { id: 'loft', name: 'Антресоль', height: 310, shelves: 1,
        front: { kind: 'flap', hinge: 'bottom', count: 2, pull: { kind: 'bar', length: 100, orientation: 'horizontal' } } },
    };
    const before = compileWebModel(buildStorageComposition({ name: 'Шкаф', blocks: [block] }).spec).scene;
    const { spec } = buildStorageComposition({ name: 'Шкаф', blocks: [{ ...block, topTier: { ...block.topTier, frontHeight } }] });
    const { scene } = compileWebModel(spec);
    const doorIds = new Set(scene.motions?.filter(motion => motion.kind === 'door').flatMap(motion => motion.tracks.flatMap(t => t.partIds)));
    expect(scene.panels.filter(p => !doorIds.has(p.id))).toEqual(before.panels.filter(p => !doorIds.has(p.id)));
    expect(scene.solids?.filter(p => !doorIds.has(p.id))).toEqual(before.solids?.filter(p => !doorIds.has(p.id)));
    expect(scene.motions?.filter(m => m.kind === 'drawer')).toEqual(before.motions?.filter(m => m.kind === 'drawer'));
    expect(spec.modules[0]).toMatchObject({ width: 1040, height: 1880, depth: 540 });
    expect(findById(scene, 'high-top-tier-divider/panel').min[1]).toBe(1570);

    const upper = scene.panels.filter(p => p.role === 'front' && p.id.startsWith('high-top-tier-'));
    const lower = scene.panels.filter(p => p.role === 'front' && p.id.startsWith('high-bay-'));
    expect(upper).toHaveLength(2);
    expect(lower).toHaveLength(2);
    for (const panel of upper) {
      expect(size(panel)[1]).toBe(frontHeight);
      expect(panel.max[1]).toBe(1878);
      const hinge = scene.motions?.flatMap(motion => motion.tracks).find(track => track.partIds.includes(panel.id));
      expect(hinge).toMatchObject({ type: 'hinge', axis: [1, 0, 0], pivot: [panel.min[0], panel.min[1], panel.min[2]] });
    }
    for (const panel of lower) {
      expect(upper[0].min[1] - panel.max[1]).toBe(4);
      const hinge = scene.motions?.flatMap(motion => motion.tracks).find(track => track.partIds.includes(panel.id));
      expect(hinge).toMatchObject({ type: 'hinge', axis: [0, 1, 0] });
    }
    expect(scene.panels.filter(p => p.role === 'front').map(p => [p.id, p.materialId]))
      .toEqual(before.panels.filter(p => p.role === 'front').map(p => [p.id, p.materialId]));
    expect(scene.solids?.filter(p => p.role === 'handle').map(p => [p.id, p.materialId, size(p)]))
      .toEqual(before.solids?.filter(p => p.role === 'handle').map(p => [p.id, p.materialId, size(p)]));
  });

  it('не даёт удлинённой створке антресоли перекрыть открытый проём', () => {
    const open = cabinet('open', 800, 1200);
    const block = {
      ...open,
      bays: [{ ...open.bays[0], zones: [{ id: 'body', name: 'Открытая ниша', height: 920 }] }],
      topTier: { id: 'top', name: 'Антресоль', height: 280, frontHeight: 360, front: { kind: 'doors' } },
    };
    expect(() => buildStorageComposition({ name: 'Ниша', blocks: [block] })).toThrow(/перекрывает открытый проём/u);
    const shaped = buildStorageComposition({ name: 'Ниша', blocks: [{ ...block, topTier: { ...block.topTier, frontHeight: 225 } }] });
    const { scene } = compileWebModel(shaped.spec);
    expect(scene.panels.filter(panel => panel.role === 'front').map(panel => size(panel)[1])).toEqual([225]);
    expect(findById(scene, 'open-top-tier-divider/panel').min[1]).toBe(920);
  });

  it('задаёт два наружных стыка независимо от подписанных внутренних перегородок',()=>{
    const block={id:'base',name:'Низкая секция',width:625,height:810,depth:390,plinth:74,
      bays:[{id:'levels',name:'Откидные отделения',width:625,zones:[
        {id:'bottom',name:'Нижнее',height:220,upperDatum:'top',upperFrontSeam:336,front:{kind:'flap',hinge:'bottom'}},
        {id:'middle',name:'Среднее',height:236,upperDatum:'bottom',upperFrontSeam:480,front:{kind:'flap',hinge:'top'}},
        {id:'top',name:'Верхнее',height:280,front:{kind:'flap',hinge:'bottom'}},
      ]}]};
    const args={name:'Три фасада',finishes:{boardMaterial:board,frontMaterial:exterior},blocks:[block]};
    const {spec}=buildStorageComposition(args),{scene}=compileWebModel(spec);
    const fronts=scene.panels.filter(panel=>panel.role==='front').sort((a,b)=>a.min[1]-b.min[1]);
    expect(fronts.map(panel=>[panel.min[1],panel.max[1],panel.materialId])).toEqual([
      [76,334,exterior],[338,478,exterior],[482,808,exterior],
    ]);
    expect(scene.panels.filter(panel=>panel.role==='partition').map(panel=>[panel.min[1],panel.max[1]])).toEqual([
      [278,294],[530,546],
    ]);
    expect(spec.modules[0]).toMatchObject({width:625,height:810,depth:390,plinth:74});
    expect(scene.motions?.flatMap(motion=>motion.tracks)).toEqual([
      expect.objectContaining({type:'hinge',pivot:[2,76,0],angleDegrees:-90}),
      expect.objectContaining({type:'hinge',pivot:[2,478,0],angleDegrees:90}),
      expect.objectContaining({type:'hinge',pivot:[2,482,0],angleDegrees:-90}),
    ]);
    expect(scene.motionWarnings??[]).toEqual([]);

    const open=structuredClone(args);
    open.blocks[0].bays[0].zones[1].front={kind:'open',hinge:'bottom'};
    expect(()=>buildStorageComposition(open)).toThrow(/двух соседних закрытых фасадов/u);
    const crossed=structuredClone(args);
    crossed.blocks[0].bays[0].zones[0].upperFrontSeam=500;
    expect(()=>buildStorageComposition(crossed)).toThrow(/не оставляет места/u);
  });

  it('выдаёт адресную ошибку вместо потери заданных ширин, высот или явного размещения', () => {
    const base = fixture();
    base.blocks[0].bays[0].width++;
    expect(() => buildStorageComposition(base)).toThrow(/ширин.*секций/);
    const shortened = fixture();
    shortened.blocks[0].bays[0].zones[0].height--;
    expect(() => buildStorageComposition(shortened)).toThrow(/высоты зон/);
    const explicit = { name: 'Конфликт', blocks: [{ ...cabinet('first', 650, 820), x: 0 }, { ...cabinet('second', 430, 820), x: 0 }] };
    expect(() => buildStorageComposition(explicit)).toThrow(/Пересекаются корпуса/);
  });
});
