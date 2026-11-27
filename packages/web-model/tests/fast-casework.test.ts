import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { compileFastCasework, type FastCaseworkView } from '../src/fast-casework.js';
import { attachFastDrawingRods } from '../src/fast-casework-rods.js';
import { verifyCompiledFastCasework } from '../src/fast-casework-verify.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import type { SourceNote } from '../src/reference-context.js';
import { actualInventory } from '../src/storage-inventory.js';
import { storageOrder } from '../src/storage-order.js';

const source: FastPerception['sources'] = [{ image: 1, role: 'drawing' }];

function measuredSectionEnvelope() {
  const layout:FastPerception={visualImage:1,sources:source,accessories:[],blocks:[
    {id:'left',name:'Левая секция',kind:'cabinet',bbox:[50,200,350,900],dimensions:{widthMm:600,heightMm:900,depthMm:400},
      faces:[{kind:'door',bbox:[50,200,350,900],pull:{kind:'bar',form:'projecting',bbox:[310,440,320,710]}}]},
    {id:'right',name:'Правая секция',kind:'cabinet',bbox:[600,200,900,900],dimensions:{widthMm:650,heightMm:950,depthMm:430,yaw:90,xMm:1500,yMm:420},
      faces:[{kind:'door',bbox:[600,200,900,900],pull:{kind:'bar',form:'projecting',bbox:[610,440,620,710]}}]},
  ]};
  const views:FastCaseworkView[] = [{image:1,widthMm:600,heightMm:900,depthMm:400,bounds:{left:55,top:30,right:355,bottom:480}},
    {image:1,widthMm:650,heightMm:950,depthMm:430,bounds:{left:480,top:30,right:805,bottom:505}}];
  return {layout,views,brief:'Две отдельные секции по размерному чертежу.'};
}

it('сверяет полный габарит каждой секции в её осях и на отметке установки с закрытыми створками',()=>{
  const output=compileFastCasework(measuredSectionEnvelope());
  expect(output.checks.filter(check=>check.label==='Полная ширина').map(check=>check.actual)).toEqual([600,650]);
  expect(output.checks.filter(check=>check.label==='Полная высота').map(check=>check.actual)).toEqual([900,950]);
  const {scene}=compileWebModel(output.spec);
  expect(scene.panels.find(part=>part.moduleId==='right'&&part.role==='top')?.max[1]).toBe(1370);
  expect(scene.solids?.filter(part=>part.role==='handle')).toHaveLength(2);
  expect(scene.motions?.filter(motion=>motion.kind==='door')).toHaveLength(2);
  expect(scene.motions?.every(motion=>motion.base===0)).toBe(true);
});

it.each(['left-width','right-width','right-height'] as const)('называет принадлежащую секции деталь за подписанным габаритом (%s)',variant=>{
  const input=measuredSectionEnvelope();
  const parentId=variant==='left-width'?'left':'right';
  const bbox:FastPerception['accessories'][number]['bbox']=variant==='left-width'?[305,400,358,413]:
    variant==='right-width'?[852,400,911,413]:[650,150,790,410];
  input.layout.accessories.push({id:'projecting-board',kind:variant==='right-height'?'panel':'shelf',parentId,bbox,
    ...(variant!=='right-height'&&{widthMm:130})});
  const label=variant==='right-height'?'полная высота':'полная ширина';
  const board=variant==='right-height'?'панель':'полка';
  expect(()=>compileFastCasework(input)).toThrow(new RegExp((parentId==='left'?'Левая':'Правая')+' секция.*'+label+'.*Настенная '+board,'u'));
});

it('не подменяет подписанную ширину корпуса явным свесом и не включает независимую полку во второй блок',()=>{
  const input=measuredSectionEnvelope();
  input.brief='Левый корпус — 600 × 900 × 400 мм. Полка с выступом справа по заданию.';
  input.layout.accessories.push({id:'documented-overhang',parentId:'left',kind:'shelf',bbox:[305,400,358,413],widthMm:130},
    {id:'independent-shelf',parentId:'right',kind:'shelf',bbox:[924,400,992,413],widthMm:100});
  const result=compileFastCasework(input),{scene}=compileWebModel(result.spec);
  expect(result.spec.modules.find(module=>module.id==='left')?.width).toBe(600);
  expect(scene.panels.find(part=>part.id==='documented-overhang/panel')?.max[0]).toBe(640);
  expect(scene.panels.some(part=>part.id==='independent-shelf/panel')).toBe(true);
  expect(result.checks.filter(check=>check.label==='Полная ширина').map(check=>check.actual)).toEqual([650]);
  expect(result.text).toMatch(/Левая секция — ширина корпуса 600 мм.*640 мм/u);
});

it('не переносит неподтверждённую подпись корпуса на проверку полного габарита',()=>{
  const input=measuredSectionEnvelope();
  input.layout.accessories.push({id:'wide-board',kind:'shelf',parentId:'left',bbox:[305,400,358,413],widthMm:130});
  const unsupported:SourceNote={image:1,role:'specification',subject:'Карточка',requirements:['Левый корпус — 600 × 900 × 400 мм.'],
    layout:[],uncertainty:[],measured:[]};
  expect(()=>compileFastCasework({...input,notes:[unsupported]})).toThrow(/Левая секция — полная ширина.*600 мм.*640 мм/u);
});

function boardOverMeasuredBench(bottom: number) {
  const input=measuredSectionEnvelope();
  const bench=input.layout.blocks[0];
  bench.kind='composition';bench.bbox=[50,50,350,950];
  bench.faces=[{kind:'door',bbox:[50,50,170,950]}, {kind:'drawer',bbox:[170,600,350,950]}];
  input.views[0].shells=[{leftMm:0,rightMm:240,widthMm:240,topMm:900},{leftMm:240,rightMm:600,widthMm:360,topMm:350}];
  input.layout.accessories=[{id:'added-board',kind:'shelf',parentId:'left',bbox:[177,bottom-20,341,bottom],
    projection:'projecting',widthMm:328,depthMm:220,thicknessMm:16}];
  return input;
}

it('проверяет объём существующей крышки внутри подписанного габарита до выпуска',()=>{
  expect(()=>compileFastCasework(boardOverMeasuredBench(604))).toThrow(/полка пересекает.*верх.*нижняя грань/iu);
  const built=compileWebModel(compileFastCasework(boardOverMeasuredBench(600)).spec).scene;
  const cap=built.panels.find(part=>part.role==='top'&&part.max[1]===350), separate=built.panels.find(part=>part.id==='added-board/panel');
  expect(cap).toBeDefined();expect(separate?.min[1]).toBe(cap?.max[1]);
  expect(separate?.max[1]).toBe(366);
});

it('привязывает подписанные габариты настенной полки к её физической детали при второй отдельной полке',()=>{
  const input=measuredSectionEnvelope();
  input.layout.accessories=[{id:'specified-board',kind:'shelf',parentId:'left',bbox:[125,302,275,318]},
    {id:'other-board',kind:'shelf',parentId:'left',bbox:[150,460,250,478],widthMm:200,depthMm:135,thicknessMm:19}];
  const notes:SourceNote[]=[{image:2,role:'specification',subject:'Техническая карточка',transcribed:true,layout:[],uncertainty:[],measured:[],
    requirements:['Настенная полка 300 × 180 × 24 мм.']}];
  const built=compileFastCasework({...input,notes}),scene=compileWebModel(built.spec).scene;
  const size=(id:string)=>{const p=scene.panels.find(part=>part.id===id+'/panel')!;return p.max.map((value,axis)=>value-p.min[axis]);};
  expect(size('specified-board')).toEqual([300,24,180]);
  expect(size('other-board')).toEqual([200,19,135]);
  expect(built.checks.filter(check=>check.scope==='Настенная полка').map(check=>check.actual)).toEqual([300,180,24,200,135,19]);
  const altered=structuredClone(scene);
  altered.panels.find(part=>part.id==='specified-board/panel')!.max[2]-=5;
  expect(()=>verifyCompiledFastCasework(altered,built.spec,[],{},[{partId:'specified-board/panel',ownerId:'left',yaw:0,depth:180}]))
    .toThrow(/Настенная полка.*Глубина.*180 мм.*175/iu);
  input.layout.accessories[1].shelfEvidence='uncertain';
  expect(()=>compileFastCasework({...input,notes})).toThrow(/ещё одна горизонтальная линия.*торец/u);
  expect(compileFastCasework({...input,notes,brief:input.brief+' Добавь ещё одну настенную полку.'}).spec).toEqual(built.spec);
  const both=structuredClone(notes);
  both[0].requirements.unshift('Дополнительная настенная полка 200 × 135 × 19 мм.');
  expect(compileFastCasework({...input,notes:both}).spec).toEqual(built.spec);
});

it('проверяет сохранённые фото-ручки до сборки и не растягивает нижний захват на верхнюю дверцу',()=>{
  const lower:[number,number,number,number]=[475,620,490,940];
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{
    id:'stack',kind:'cabinet',bbox:[80,80,920,950],dimensions:{widthMm:1000,heightMm:2000,depthMm:460},faces:[
      {kind:'door',bbox:[80,310,500,950],finish:'front-white',pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:lower,evidence:'visual'}},
      {kind:'door',bbox:[80,80,500,310],finish:'front-graphite',pull:{kind:'bar',form:'projecting',bbox:lower,evidence:'visual'}},
      {kind:'door',bbox:[500,80,920,950],finish:'front-white'},
    ]}]};
  const {scene}=compileWebModel(compileFastCasework({layout,brief:'Сделай шкаф по фото.'}).spec);
  expect(scene.panels.filter(part=>part.role==='front')).toHaveLength(3);
  const pulls=scene.solids?.filter(part=>part.role==='handle')??[];
  expect(pulls).toHaveLength(1);
  const owner=scene.panels.find(part=>part.groupId===pulls[0].groupId&&part.role==='front');
  expect(owner?.max[1]).toBeLessThan(1600);
  expect(owner?.materialId).not.toBe('front-graphite');
  expect(pulls[0].name).toBe('Профильная ручка в тон фасада');
});

it('для двух створок в общем пролёте монтирует ручку на её створку и допускает явно указанный комплект',()=>{
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{
    id:'cabinet',kind:'cabinet',bbox:[80,80,920,950],dimensions:{widthMm:860,heightMm:1980,depthMm:510},faces:[
      {kind:'door',bbox:[80,80,920,950],count:2,repeat:'x',finish:'front-graphite',
        pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:[502,512,518,781],evidence:'visual'}},
    ]}]};
  const brief='Шкаф по фото, две распашные двери в общем проёме и без вертикальной перегородки.';
  const make=(text:string)=>compileWebModel(compileFastCasework({layout,brief:text}).spec).scene;
  const scene=make(brief), fronts=scene.panels.filter(part=>part.role==='front').sort((a,b)=>a.min[0]-b.min[0]);
  expect(fronts).toHaveLength(2);
  expect(scene.panels.filter(part=>part.role==='partition')).toHaveLength(0);
  const pull=scene.solids?.filter(part=>part.role==='handle')??[];
  expect(pull).toHaveLength(1);
  expect(pull[0].groupId).toBe(fronts[1].groupId);
  const explicit=make(brief.slice(0,-1)+', на обеих створках одинаковые накладные ручки.');
  expect(explicit.panels.filter(part=>part.role==='front')).toEqual(scene.panels.filter(part=>part.role==='front'));
  expect(explicit.solids?.filter(part=>part.role==='handle')).toHaveLength(2);
  layout.blocks[0].faces[0].pull!.bbox=[492,512,508,781];
  expect(make(brief).solids?.filter(part=>part.role==='handle')??[]).toHaveLength(0);
  const face=layout.blocks[0].faces[0];
  layout.blocks[0].faces=[{...face,count:undefined,repeat:undefined,bbox:[80,80,500,950],pull:{...face.pull!,bbox:[480,622,498,843]}},
    {...face,count:undefined,repeat:undefined,bbox:[500,80,920,950],pull:{...face.pull!,bbox:[502,512,518,781]}}];
  const observed=make(brief),individual=observed.solids?.filter(part=>part.role==='handle')??[];
  expect(new Set(individual.map(part=>part.groupId)).size).toBe(2);
  expect(new Set(individual.map(part=>part.max[1]-part.min[1])).size).toBe(2);
  expect(observed.panels.filter(part=>part.role==='partition')).toHaveLength(0);
});
it('запрашивает уточнение разметки, если модель пропустила явно указанную настенную панель', () => {
  const layout: FastPerception = { visualImage: 1, sources: source,
    blocks: [{ id: 'simple', kind: 'cabinet', bbox: [80, 90, 800, 940],
      dimensions: { widthMm: 600, heightMm: 1200, depthMm: 400 }, faces: [] }], accessories: [] };
  const note: SourceNote = { image: 2, role: 'specification', subject: 'Отделка',
    requirements: ['Реечная панель и полка 800 × 220 × 18 мм.'], layout: [], measured: [], uncertainty: [], transcribed: true };
  expect(() => compileFastCasework({ layout, brief: 'Собери шкаф', notes: [note] })).toThrow('По карточке требуется реечная панель');
});
const dimensions = { widthMm: 1240, heightMm: 1900, depthMm: 450, plinthMm: 80 };
const front = 'board-egger-h3157-st12-16';
const body = 'board-egger-u702-st9-16';
const card: SourceNote = { image: 2, role: 'specification', subject: 'Материалы и размеры', layout: [], measured: [], uncertainty: [],
  requirements: ['Корпус: ЛДСП EGGER U702 ST9.', 'Фасад: ЛДСП EGGER H3157 ST12.',
    '2 зеркальные двери с торцевыми ручками, настенное зеркало, вешалка на 4 крючка.',
    'Полка 500 × 210 × 20 мм.', 'Всего 3 внутренних полки, 4 штанги.', 'Фурнитура: BLUM.'] };
const layout: FastPerception = {
  visualImage: 1, sources: [...source, { image: 2, role: 'specification' }],
  blocks: [{ id: 'closet', name: 'Гардероб', kind: 'composition', bbox: [100, 100, 600, 900], dimensions: { ...dimensions, sourceImage: 2 }, faces: [
    { kind: 'door', bbox: [100, 100, 600, 232], count: 4, repeat: 'x' },
    { kind: 'mirror', bbox: [100, 232, 350, 866], count: 2, repeat: 'x', pull: { kind: 'edge', bbox: [216, 612, 222, 818] } },
    { kind: 'door', bbox: [350, 232, 600, 866], count: 2, repeat: 'x' },
  ] }],
  accessories: [
    { id: 'backing', kind: 'slats', parentId: 'closet', bbox: [630, 260, 895, 754], count: 16, finish: 'Реечная панель, Кашемир серый' },
    { id: 'rail', kind: 'hooks', parentId: 'backing', bbox: [640, 460, 748, 482], count: 4 },
    { id: 'ledge', kind: 'shelf', parentId: 'backing', bbox: [635, 306, 845, 322] },
    { id: 'mirror', kind: 'mirror', parentId: 'backing', bbox: [764, 380, 881, 701] },
  ],
};
const view: FastCaseworkView = { image: 1, bounds: { left: 12, top: 30, right: 322, bottom: 505 }, ...dimensions,
  shells: [{ leftMm: 0, rightMm: 620, widthMm: 620, clearWidthMm: 588, topMm: 1900 },
    { leftMm: 620, rightMm: 1240, widthMm: 620, clearWidthMm: 588, topMm: 1900 }],
  topBox: { heightMm: 350, bottomMm: 1550, clearHeightMm: 318 },
  columns: [16, 318, 636, 938].map((leftMm, index) => ({ leftMm, rightMm: leftMm + 286,
    bottomMm: 80, topMm: 1550, clearWidthMm: 286, shelfLevelsMm: index < 3 ? [index * 80 + 280] : [],
    rodLevelsMm: [[1410], [850, 1350], [1370], []][index],
  })),
};

describe('Детерминированная сборка по распознанным фасадам и чертежу', () => {
  it('проверяет число реек по видимым периодам и сохраняет прямо указанное количество',()=>{
    const input=structuredClone(layout), panel=input.accessories.find(item=>item.kind==='slats')!;
    Object.assign(panel,{count:2,slatWidthMm:12,slatPitchMm:25,slatMinimumCount:9});
    const physical=(brief:string)=>{
      const {spec}=compileFastCasework({layout:input,views:[view],brief,notes:[card]});
      const {scene}=compileWebModel(spec);
      return scene.panels.filter(part=>/Рейка \d+$/u.test(part.name));
    };
    const observed=physical('Собери по фото и чертежу.');
    expect(observed.length).toBeGreaterThanOrEqual(9);
    expect(observed[1].min[0]-observed[0].min[0]).toBeCloseTo(25);
    expect(physical('Установи 8 реек.')).toHaveLength(8);
  });
  it('сохраняет наружный размер, вложенные числовые проёмы, материал и подвижные закрытия', () => {
    const { spec, checks, unresolved } = compileFastCasework({ layout, views: [{ ...view, unresolved: ['Одна подпись неразборчива.'] }],
      brief: 'Фасады и отделения по чертежу.', notes: [card] });
    const { scene, glb } = compileWebModel(spec);
    expect(scene.units).toBe('mm');
    expect(glb.toString('ascii', 0, 4)).toBe('glTF');
    expect(spec.modules.map(m => [m.x, m.width, m.height, m.depth, m.boardMaterial])).toEqual([
      [0, 620, 1900, 450, body], [620, 620, 1900, 450, body],
    ]);
    expect(scene.panels.filter(panel => panel.id.includes('top-tier-divider')).map(p => p.min[1])).toEqual([1550, 1550]);
    expect(scene.panels.filter(panel => panel.id.includes('bay-divider')).map(p => p.min[0])).toEqual([302, 922]);
    expect(scene.panels.filter(panel => panel.role === 'front' && panel.materialId === front)).toHaveLength(6);
    expect(scene.panels.filter(panel => panel.role === 'front' && panel.materialId === 'front-mirror-silver-4')
      .map(panel => panel.max[2] - panel.min[2])).toEqual([4, 4]);
    expect(scene.panels.filter(panel => panel.role === 'front').every(panel => panel.min[2] === 0)).toBe(true);
    expect(scene.panels.filter(panel => panel.name.startsWith('Подложка · Зеркальная створка')).map(panel => panel.min[2])).toEqual([4, 4]);
    expect(scene.motions?.filter(motion => motion.kind === 'door')).toHaveLength(8);
    const handles = scene.solids!.filter(solid => solid.role === 'handle');
    expect(handles).toHaveLength(2);
    expect(handles[0].min[0]).toBeGreaterThan(265);
    expect(handles[1].max[0]).toBeLessThan(355);
    for (const handle of handles) {
      const motion = scene.motions!.flatMap(item => item.tracks).find(track => track.partIds.includes(handle.id));
      expect(motion?.type).toBe('hinge');
      if (motion?.type === 'hinge') expect(Math.abs(motion.pivot[0] - handle.min[0])).toBeGreaterThan(250);
    }
    expect(scene.panels.filter(panel => panel.role === 'shelf' && panel.moduleId.startsWith('closet')).map(p => p.min[1])).toEqual([280, 360, 440]);
    expect(actualInventory(spec)).toMatchObject({ mirrors: 2, wallMirrors: 1, hooks: 4, rods: 4, shelves: 3 });
    expect(scene.solids!.filter(part => /^Штанга /u.test(part.name)).map(part => part.min[1] + 12.5)).toEqual([1410, 850, 1350, 1370]);
    const wallShelf = spec.panels.find(panel => panel.name === 'Настенная полка');
    expect(wallShelf).toMatchObject({ uSize: 500, vSize: 210, thickness: 20 });
    const slats = scene.panels.filter(panel => /Рейка \d+$/u.test(panel.name));
    expect(slats).toHaveLength(16);
    expect(slats.every(panel => panel.materialId === body)).toBe(true);
    expect(spec.groups?.some(group => group.properties?.PERO_HARDWARE_BRAND === 'BLUM')).toBe(true);
    expect(checks.filter(check => check.label.startsWith('Чистая ширина отсека')).map(check => [check.expected, check.actual]))
      .toEqual([[286, 286], [286, 286], [286, 286], [286, 286]]);
    expect(checks.filter(check => check.scope === 'Настенная полка').map(check => check.actual)).toEqual([500, 210, 20]);
    expect(checks.some(check => check.label === 'Высота цоколя' && check.actual === 80)).toBe(true);
    expect(unresolved).toEqual(['Гардероб — Одна подпись неразборчива.']);

    const drift = { ...scene, panels: scene.panels.map(panel => panel.id === 'closet-b1/side-l' ?
      { ...panel, max: [panel.max[0] + 1, panel.max[1], panel.max[2]] as typeof panel.max } : panel) };
    expect(() => verifyCompiledFastCasework(drift, spec, [{ id: 'closet', name: 'Гардероб', view, yaw: 0, x: 0, y: 0, z: 0,
      width: 1240, height: 1900, depth: 450, plinth: 80, signedDepth: true, signedPlinth: true, blockIds: ['closet-b1', 'closet-b2'] }], {}))
      .toThrow(/Чистая ширина корпуса.*в геометрии 587/u);
  });

  it('строит и переоткрывает один размерный шкаф при числовой правке 2 → 3 створки', () => {
    const make = (count: number): FastPerception => ({ visualImage: 1, sources: source, accessories: [],
      blocks: [{ id: 'case', kind: 'cabinet', bbox: [80, 140, 920, 880], dimensions: { widthMm: 900, heightMm: 700, depthMm: 380 },
        faces: [{ kind: 'door', bbox: [80, 140, 920, 880], count, repeat: 'x' }] }] });
    const before = compileFastCasework({ layout: make(2), brief: 'Две двери.' });
    const after = compileFastCasework({ layout: make(3), brief: 'Добавь третью дверь.' });
    const originals = compileWebModel(before.spec).scene, edited = compileWebModel(after.spec).scene;
    expect(before.spec.panels).toHaveLength(0);
    expect(after.spec.modules[0]).toMatchObject({ width: 900, height: 700, doors: 3 });
    expect(originals.panels.filter(p => p.role === 'front')).toHaveLength(2);
    expect(edited.panels.filter(p => p.role === 'front').map(p => p.max[0] - p.min[0])).toEqual([296, 296, 296]);
    expect(edited.panels.filter(p => p.role !== 'front')).toEqual(originals.panels.filter(p => p.role !== 'front'));
    expect(edited.motions?.filter(m => m.kind === 'door')).toHaveLength(3);
    const widened = { ...after.spec, modules: [{ ...after.spec.modules[0], width: 1020, shelves: 2 }] };
    const next = compileWebModel(widened).scene;
    expect(next.panels.filter(p => p.role === 'front').map(p => p.max[0] - p.min[0])).toEqual([336, 336, 336]);
    expect(next.panels.filter(p => p.role === 'shelf')).toHaveLength(2);
  });

  it('выдаёт обычный редактируемый модуль для отдельных одинаковых створок с общей отделкой', () => {
    const simple: FastPerception = { visualImage: 1, sources: source, accessories: [], inventory: { shelves: 1 },
      blocks: [{ id: 'uniform', kind: 'cabinet', bbox: [50, 100, 950, 900], dimensions: { widthMm: 630, heightMm: 810, depthMm: 390 },
        faces: [{ kind: 'door', bbox: [53, 105, 500, 895], finish: 'front-graphite' },
          { kind: 'door', bbox: [500, 105, 946, 895], finish: 'front-graphite' }],
      }] };
    const { spec } = compileFastCasework({ layout: simple, brief: 'Одна полка и две распашные двери.' });
    expect(spec.panels).toHaveLength(0);
    expect(spec.modules[0]).toMatchObject({ doors: 2, shelves: 1, frontMaterial: 'front-graphite' });
    const requested = structuredClone(simple);
    requested.blocks[0].faces[0].pull = { kind: 'edge', bbox: [480, 600, 493, 750] };
    const custom = compileFastCasework({ layout: requested, brief: 'Две распашные двери.' });
    expect(custom.spec.solids?.filter(part => part.role === 'handle')).toHaveLength(1);
  });

  it.each([
    ['cabinet', 'Белая ХДФ, 3 мм, накладная'], ['composition', 'Белая ХДФ, 3 мм, накладная'],
    ['cabinet', 'front-graphite'], ['composition', 'МДФ Антрацит 18 мм'], ['composition', 'board-oak'],
  ] as const)('разносит материалы корпуса и фасада в ветке %s при визуальном предположении %s', (kind, visibleEnds) => {
    const materials: SourceNote[] = [
      { image: 2, role: 'detail', transcribed: true, subject: 'Подписанный образец отделки',
        requirements: ['Фасад: МДФ Антрацит 18 мм'], layout: [], uncertainty: [], measured: [] },
      { image: 3, role: 'specification', transcribed: true, subject: 'Спецификация шкафа', requirements: [
        'Корпус Белая ЛДСП, 16 мм', 'Спинка Белая ХДФ, 3 мм, накладная', 'Всего 1 внутренняя полка.',
      ], layout: [], uncertainty: [], measured: [] },
    ];
    const brief = 'Спроектируй один шкаф по приложениям. Ширина 600, высота 720 и глубина 400 мм. Не добавляй выступающих ручек, перегородок, ящиков, цоколя или столешницы.';
    expect(storageOrder(brief, materials)).toMatchObject({ boardMaterial: 'board-white', frontMaterial: 'front-graphite', backMaterial: 'back-white' });
    const input: FastPerception = { visualImage: 1, sources: [...source, { image: 2, role: 'detail' }, { image: 3, role: 'specification' }],
      accessories: [], finishes: { front: 'МДФ «Антрасит», 18 мм', visibleEnds }, blocks: [{
        id: 'wardrobe', name: 'Шкаф', kind, bbox: [30, 40, 930, 940], dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
        faces: [
          { kind: 'door', bbox: [33, 42, 330, 936], finish: 'board-white', pull: { kind: 'edge' } },
          { kind: 'door', bbox: [330, 42, 630, 936], finish: 'front-glass-graphite-6', pull: { kind: 'edge' } },
          { kind: 'door', bbox: [630, 42, 928, 936], finish: 'МДФ «Антрасит», 18 мм', pull: { kind: 'edge' } },
        ],
      }],
    };
    const { spec, text, checks } = compileFastCasework({ layout: input, brief, notes: materials });
    const { scene } = compileWebModel(spec);
    expect(scene.bounds).toEqual({ min: [0, 0, 0], max: [600, 720, 400] });
    expect(scene.panels.filter(panel => panel.role === 'front').map(panel => [panel.materialId, panel.max[2] - panel.min[2]]))
      .toEqual([['front-graphite', 18], ['front-graphite', 18], ['front-graphite', 18]]);
    expect(scene.panels.filter(panel => panel.role === 'shelf').map(panel => panel.materialId)).toEqual(['board-white']);
    const carcass = scene.panels.filter(panel => ['side-l', 'side-r', 'top', 'bottom', 'shelf'].includes(panel.role));
    expect(carcass).toHaveLength(5);
    expect(carcass.map(panel => {
      const axis = panel.plane === 'yz' ? 0 : panel.plane === 'xz' ? 1 : 2;
      return [panel.materialId, panel.max[axis] - panel.min[axis]];
    })).toEqual(Array.from({ length: 5 }, () => ['board-white', 16]));
    expect(scene.panels.some(panel => panel.role === 'plinth')).toBe(false);
    expect(scene.panels.find(panel => panel.role === 'back')?.materialId).toBe('back-white');
    expect(scene.solids?.filter(part => part.role === 'handle') ?? []).toHaveLength(0);
    expect(checks).toContainEqual(expect.objectContaining({ scope: 'Фасады', expected: 18, actual: 18, source: 'specification' }));
    expect(text).not.toMatch(/Декор «.*(?:Антрасит|ХДФ)/u);
    expect(spec.panels.some(panel => panel.role === 'front')).toBe(kind === 'composition');

    const wrong = { ...scene, panels: scene.panels.map(panel => panel.role === 'front' ? { ...panel, materialId: 'board-white' } : panel) };
    expect(() => verifyCompiledFastCasework(wrong, spec, [], {}, undefined, { front: 'front-graphite' }))
      .toThrow(/спецификации.*Антрацит/u);
    const thin = { ...scene, panels: scene.panels.map(panel => panel.role === 'front' ?
      { ...panel, max: [panel.max[0], panel.max[1], panel.min[2] + 16] as typeof panel.max } : panel) };
    expect(() => verifyCompiledFastCasework(thin, spec, [], {}, undefined, { front: 'front-graphite' }))
      .toThrow(/В геометрии.*16 мм/u);
  });

  it.each([false, true])('сохраняет заданную наружную отделку и цоколь из плиты исходной толщины (%s)', decor => {
    const layout: FastPerception = { visualImage: 1, sources: source, accessories: [], finishes: { visibleEnds: 'front-graphite' },
      blocks: [{ id: 'wardrobe', kind: 'composition', bbox: [100, 100, 900, 900],
        dimensions: { widthMm: 600, heightMm: 730, depthMm: 400, plinthMm: 70 },
        faces: [{ kind: 'door', bbox: [100, 100, 900, 810], count: 3, repeat: 'x' }] }] };
    const brief = 'Корпус: белая ЛДСП 16 мм. ' + (decor
      ? 'Фасады: ЛДСП EGGER H3157 ST12. Видимые боковины и цоколь в декоре фасадов.'
      : 'Фасады: МДФ Антрацит 18 мм. Боковины и цоколь из той же ЛДСП, что и корпус.');
    const { scene } = compileWebModel(compileFastCasework({ layout, brief }).spec);
    const outer = scene.panels.filter(panel => ['side-l', 'side-r', 'plinth'].includes(panel.role));
    expect(outer).toHaveLength(3);
    expect(outer.every(panel => panel.materialId === (decor ? front : 'board-white'))).toBe(true);
  });

  it('сохраняет явно подписанное стекло только на верхних фасадах', () => {
    const input: FastPerception = { visualImage: 1, sources: source, accessories: [],
      blocks: [{ id: 'display', name: 'Витрина', kind: 'composition', bbox: [100, 100, 900, 900],
        dimensions: { widthMm: 800, heightMm: 1480, depthMm: 400 }, faces: [
          { kind: 'door', bbox: [100, 100, 900, 500], finish: 'front-glass-clear-6' },
          { kind: 'door', bbox: [100, 500, 900, 900], finish: 'front-glass-clear-6' },
        ],
      }],
    };
    const { spec } = compileFastCasework({ layout: input, brief: 'Собери витрину. Фасад: МДФ Антрацит 18 мм. Верхние фасады: стекло прозрачное 6 мм.' });
    const { scene } = compileWebModel(spec);
    expect(scene.panels.filter(panel => panel.role === 'front').map(panel => [panel.materialId, panel.max[2] - panel.min[2]]))
      .toEqual([['front-graphite', 18], ['front-glass-clear-6', 6]]);
  });

  it.each([
    { wording: 'Ширина 600, высота 720 и глубина 400 мм. Не добавляй выступающих ручек, перегородок, ящиков, цоколя или столешницы.',
      handles: 0, depth: 400, total: 400 },
    { wording: 'Ширина 600, высота 720 и глубина 400 мм. Добавь длинные торцевые ручки.', handles: 2, depth: 378, total: 400 },
    { wording: 'Ширина 600, высота 720, глубина корпуса 400 мм. Добавь длинные торцевые ручки.', handles: 2, depth: 400, total: 422 },
    { wording: 'Ширина 600, высота 720 и глубина 400 мм без учёта выступающих ручек. Добавь торцевые ручки.', handles: 2, depth: 400, total: 422 },
  ])('сверяет полный габарит с фактической фурнитурой, корпус $depth мм, полный размер $total мм', ({ wording, handles, depth, total }) => {
    // The public failure's closed body was 400 mm, with two inferred pulls projecting 22 mm each.
    const photographed: FastPerception = { visualImage: 1, sources: source, accessories: [], inventory: { shelves: 1 },
      finishes: { hardware: 'Без выступающих ручек', front: 'front-graphite' },
      blocks: [{ id: 'wardrobe', kind: 'cabinet', name: 'Шкаф распашной', bbox: [120, 145, 860, 930],
        dimensions: { widthMm: 618, heightMm: 739, depthMm: 415 }, faces: [{ kind: 'door', bbox: [127, 150, 853, 925], count: 2, repeat: 'x',
          pull: { kind: 'edge', bbox: [470, 430, 484, 720] } }] }],
    };
    const { spec, checks, text } = compileFastCasework({ layout: photographed, brief: 'Спроектируй один шкаф по приложениям. ' + wording });
    const { scene } = compileWebModel(spec);
    expect(scene.bounds.max.map((mm, axis) => mm - scene.bounds.min[axis])).toEqual([600, 720, total]);
    expect(spec.modules[0]).toMatchObject({ width: 600, height: 720, depth });
    expect(scene.solids?.filter(part => part.role === 'handle') ?? []).toHaveLength(handles);
    expect(scene.panels.filter(part => part.role === 'front')).toHaveLength(2);
    expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(1);
    expect(text).not.toContain('Декор «Без выступающих ручек»');
    const proof = checks.find(check => check.label === 'Полная глубина');
    if (total === 400) expect(proof).toMatchObject({ actual: 400, expected: 400 });
    else expect(proof).toBeUndefined();
    if (handles) expect(text).toContain(`Полная глубина с фурнитурой ${total} мм`);
  });

  it('восстанавливает закрывания по низким размерным проёмам и сохраняет нишу над сиденьем', () => {
    const stepped: FastPerception = { visualImage: 1, sources: source, inventory: { drawers: 1, flaps: 2 },
      accessories: [{ id: 'slats', parentId: 'step', kind: 'slats', bbox: [340, 100, 750, 596], count: 16 }],
      blocks: [{ id: 'step', kind: 'composition', bbox: [100, 100, 750, 900], dimensions: { widthMm: 1300, heightMm: 1800, depthMm: 460 },
        faces: [{ kind: 'door', bbox: [100, 100, 340, 900] },
          { kind: 'open', bbox: [340, 180, 510, 714] },
          { kind: 'drawer', bbox: [340, 738, 510, 872], count: 2, repeat: 'y', pull: { kind: 'push' } },
          { kind: 'drawer', bbox: [510, 609, 750, 873], pull: { kind: 'push' } },
        ] }] };
    const measured: FastCaseworkView = { bounds: { left: 10, top: 10, right: 270, bottom: 370 }, widthMm: 1300, heightMm: 1800, plinthMm: 70,
      shells: [{ leftMm: 0, rightMm: 480, widthMm: 480, topMm: 1800 },
        { leftMm: 480, rightMm: 820, widthMm: 340, topMm: 400, sharedSides: { left: true, right: true } },
        { leftMm: 820, rightMm: 1300, widthMm: 480, topMm: 690 }],
      columns: [[16, 464, 1800], [480, 820, 400], [836, 1284, 690]].map(([leftMm, rightMm, topMm]) => ({
        leftMm, rightMm, topMm, bottomMm: 70, clearWidthMm: rightMm - leftMm, shelfLevelsMm: topMm === 690 ? [400] : [],
      })),
    };
    const { spec } = compileFastCasework({ layout: stepped, views: [measured], brief: 'Открывание нажатием у ящика и откидных фасадов.' });
    expect(spec.modules.map(m => [m.width, m.height, m.plinth, m.sharedSides])).toEqual([
      [480, 1800, 70, undefined], [340, 400, 70, { left: true, right: true }], [480, 690, 70, undefined],
    ]);
    expect(actualInventory(spec)).toMatchObject({ drawers: 1, flaps: 2, shelves: 0 });
    const scene = compileWebModel(spec).scene;
    expect(scene.panels.find(panel => panel.role === 'drawer-front')).toMatchObject({ moduleId: 'step-b2', min: [482, 72, 0] });
    const hinged = scene.motions?.filter(motion => motion.tracks.some(track => track.type === 'hinge' && track.axis[1] === 0));
    expect(hinged?.every(motion => motion.id.startsWith('step-b3'))).toBe(true);
    expect(scene.groups?.filter(group => group.properties?.PERO_MECHANISM_TYPE).map(group => group.properties)).toEqual([
      { PERO_OPENING_METHOD: 'Открывание нажатием', PERO_MECHANISM_TYPE: 'drawer-slide' },
      { PERO_OPENING_METHOD: 'Открывание нажатием', PERO_MECHANISM_TYPE: 'flap-horizontal' },
      { PERO_OPENING_METHOD: 'Открывание нажатием', PERO_MECHANISM_TYPE: 'flap-horizontal' },
    ]);
    expect(scene.panels.filter(panel => panel.moduleId === 'step-b2').every(panel => panel.max[1] <= 400)).toBe(true);
    const backing = scene.panels.find(panel => panel.id === 'slats/panel')!;
    expect(backing.min).toEqual([480, 400, 444]);
    expect(backing.max).toEqual([1300, 1800, 460]);
    expect(backing.contours?.[0].map(segment => segment.start)).toEqual([
      [0, 0], [340, 0], [340, 290], [820, 290], [820, 1400], [0, 1400],
    ]);
    expect(scene.panels.filter(panel => panel.id.startsWith('slats-slat-') && panel.min[0] >= 820)
      .every(panel => panel.min[1] === 690 && panel.max[2] <= 460)).toBe(true);

    const tiered = structuredClone(stepped);
    for (const face of tiered.blocks[0].faces.filter(face => face.kind === 'drawer')) {
      const [left, top, right] = face.bbox;
      face.pull = { kind: 'edge', bbox: [left, top, right, top + 6] };
    }
    tiered.blocks.push({ id: 'loft', name: 'Высокий шкаф', kind: 'cabinet', bbox: [795, 100, 995, 900],
      dimensions: { widthMm: 720, heightMm: 1800, depthMm: 460 }, faces: [
        { kind: 'drawer', bbox: [795, 100, 995, 220], count: 4, repeat: 'x' },
        { kind: 'door', bbox: [795, 220, 995, 870], count: 2, repeat: 'x' },
      ] });
    const loftView = { bounds: { left: 310, top: 10, right: 454, bottom: 370 }, widthMm: 720, heightMm: 1800,
      depthMm: 460, plinthMm: 70, topBox: { heightMm: 360, bottomMm: 1440 }, columns: [
        { leftMm: 16, rightMm: 704, bottomMm: 70, topMm: 1440, clearWidthMm: 688, shelfLevelsMm: [] },
      ] };
    const brief = 'Один выдвижной ящик и две откидные секции. Открывание нажатием у ящика и откидных фасадов.';
    for (const kind of ['drawer', 'flap'] as const) {
      tiered.blocks[1].faces[0].kind = kind;
      const adjusted = compileFastCasework({ layout: tiered, views: [measured, loftView], brief });
      const finished = compileWebModel(adjusted.spec).scene;
      const loftFaces = finished.panels.filter(panel => panel.role === 'front' && panel.id.startsWith('loft-top-tier-'));
      expect(loftFaces).toHaveLength(4);
      expect(loftFaces.map(panel => panel.min[1])).toEqual([1532, 1532, 1532, 1532]);
      expect(finished.panels.find(panel => panel.id === 'loft-top-tier-divider/panel')?.min[1]).toBe(1440);
      expect(actualInventory(adjusted.spec)).toMatchObject({ drawers: 1, flaps: 2 });
      expect(finished.solids?.filter(part => part.role === 'handle') ?? []).toHaveLength(0);
    }
    expect(() => compileFastCasework({ layout: tiered, views: [measured, loftView],
      brief: brief + '\nВерхние фасады антресоли откидные.' })).toThrow(/Комплектация/u);
  });

  it('привязывает только полный набор изолированных круглых обозначений штанг', async () => {
    const width = 180, height = 240;
    const pixels = Buffer.alloc(width * height, 255);
    for (const [cx, cy] of [[50, 54], [50, 132], [130, 76]]) {
      for (let y = cy - 5; y <= cy + 5; y++) for (let x = cx - 5; x <= cx + 5; x++) {
        const radius = Math.hypot(cx - x, cy - y);
        if (radius >= 3.6 && radius <= 4.8) pixels[y * width + x] = 20;
      }
    }
    // A full shelf and a filled symbol do not count as rod ends.
    pixels.fill(20, 160 * width + 12, 160 * width + 168);
    for (let y = 85; y < 95; y++) pixels.fill(20, y * width + 45, y * width + 55);
    const png = await sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
    const rect: FastCaseworkView = { bounds: { left: 10, top: 20, right: 170, bottom: 220 }, widthMm: 800, heightMm: 1000,
      columns: [[0, 400], [400, 800]].map(([leftMm, rightMm]) => ({ leftMm, rightMm, bottomMm: 60, topMm: 1000, shelfLevelsMm: [300] })) };
    const result = await attachFastDrawingRods(png, [rect], 3);
    expect(result[0].columns?.map(column => column.rodLevelsMm)).toEqual([[440, 830], [720]]);
    expect(await attachFastDrawingRods(png, [rect], 4)).toEqual([rect]);
    expect(rect.columns?.[0].rodLevelsMm).toBeUndefined();
  });

  it('не принимает ошибочные подтверждённые пролёты и потерю видимого или подписанного предмета', () => {
    const malformed = { ...view, columns: view.columns!.map(column => ({ ...column, clearWidthMm: column.clearWidthMm! + 18 })) };
    expect(() => compileFastCasework({ layout, views: [malformed], brief: '', notes: [card] })).toThrow(/ширины проёмов/u);
    const noMirror = { ...layout, accessories: layout.accessories.filter(item => item.kind !== 'mirror') };
    expect(() => compileFastCasework({ layout: noMirror, views: [view], brief: '', notes: [card] })).toThrow(/Настенные зеркала.*в геометрии 0/u);
  });
});
