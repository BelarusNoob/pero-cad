import { rotateY, yawMatrix } from '@bazis/geometry';
import { describe, expect, it } from 'vitest';
import { inLoop, sample } from '../src/contours.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { furnishPhotoNiches, type PhotoNiche } from '../src/fast-casework-niche.js';
import { resolvePhotoMount } from '../src/fast-casework-niche-mount.js';
import { fitPocketAboveSeat } from '../src/fast-casework-niche-opening.js';
import { buildPocketLining } from '../src/fast-casework-niche-pocket.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import type { Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

function ordinaryNiche(opening: [number, number, number, number], brief = '', wallFront?: [number, number, number, number]) {
  const parentId = 'cabinet', face: [number, number, number, number] = [220,220,480,700];
  const layout: FastPerception = { visualImage:1, sources:[{image:1,role:'appearance'}], blocks:[{
    id:parentId,name:'Шкаф',kind:'cabinet',bbox:[100,100,500,900],faces:[{kind:'open',bbox:face}],
    pockets:[{id:'opening',shape:'inset',opening,back:[230,233,470,686],wallFront}],
  }], accessories:[
    {id:'upper-light',parentId,kind:'light',fixture:'round-flush',bbox:[350,360,368,378]},
    {id:'lower-light',parentId,kind:'light',fixture:'round-flush',bbox:[350,430,368,448]},
  ] };
  const niche: PhotoNiche = {id:'cabinet-niche',moduleId:parentId,clearFront:0,
    body:{id:parentId,x:0,y:0,z:0,yaw:0,width:800,height:1600,depth:520,visual:layout.blocks[0]},
    observed:{left:240,right:760,bottom:400,top:1360},inside:{left:256,right:744,bottom:376,top:1344}};
  return furnishPhotoNiches(layout,[niche],{board:'board-oak',back:'back-hdf',metal:'metal-zinc',
    wallMaterial:'board-beige-matte-preview-16',assumptions:new Set(),brief});
}

it('сохраняет единую стенку ниши при повторе и небольшом расхождении её видимых границ', () => {
  for (const result of [
    ordinaryNiche([220,220,480,700]),
    ordinaryNiche([219,222,481,698],'',[220,220,480,700]),
    ordinaryNiche([220,220,480,680],'',[220,220,243,700]),
  ]) {
    expect(result.sections).toHaveLength(0);
    expect(result.wallPanels.map(panel=>panel.name)).toEqual(['Отделка открытой ниши']);
    expect(result.roundSockets.get('cabinet-niche')).toHaveLength(2);
    expect(result.solids.filter(part=>part.role==='light-cover')).toHaveLength(2);
  }
  expect(ordinaryNiche([244,288,448,580]).sections).toHaveLength(1);
  expect(ordinaryNiche([220,220,480,680],'',[220,220,305,700]).sections).toHaveLength(1);
  expect(ordinaryNiche([220,220,480,700],'Карман в двойной стенке.').sections).toHaveLength(1);
});

const brief = 'Подвесной шкаф, без ножек и цоколя. Низ шкафа 130 мм от пола. Корпус ЛДСП. Открытая часть — шпон дуба. Карман в двойной стенке. Выдвижные ящики: 1 шт — BOYARD СТАРТ. LED 3000 К.';
function fixture(width: number, height: number, depth: number, yaw: 0|90|180|270, recess: number, seatDepth: number): FastPerception {
  const parentId = 'entry-kit';
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: parentId, name: 'Шкаф с открытым отсеком', kind: 'cabinet',
    bbox: [100, 80, 940, 920], dimensions: { widthMm: width, heightMm: height, depthMm: depth, yaw, plinthMm: 90 },
    mounting: { support: 'wall', evidence: 'visual', gap: [100, 920, 940, 964] },
    pockets: [{ id: 'alcove', shape: 'inset', opening: [694, 588, 910, 659],
      wallFront: [645, 100, 937, 780], evidence: 'brief', setbackMm: recess }], faces: [
      { kind: 'door', bbox: [100, 80, 642, 920], count: 2, repeat: 'x' },
      { kind: 'open', bbox: [642, 100, 940, 588] }, { kind: 'open', bbox: [642, 588, 940, 790] },
      { kind: 'drawer', bbox: [642, 818, 940, 920], pull: { kind: 'push' } },
    ] }], accessories: [
      { id: 'return-edge', parentId, kind: 'shelf', bbox: [688, 659, 917, 665], pocketId: 'alcove', projection: 'flush' },
      { id: 'separate', parentId, kind: 'shelf', bbox: [674, 421, 901, 430], depthMm: 150 },
      { id: 'led', parentId, kind: 'light', bbox: [710, 586, 901, 593], pocketId: 'alcove' },
      { id: 'seat', parentId, kind: 'seat', bbox: [650, 755, 926, 814], widthMm: 375, thicknessMm: 48, depthMm: seatDepth },
    ],
  };
}

it('переносит измеренные центры крючков на монтажную плоскость с неравным шагом',()=>{
  const layout=fixture(1540,2280,490,0,72,235), body=layout.blocks[0], positions=[690,765,892];
  const row:FastPerception['accessories'][number]={id:'mounted-hooks',parentId:body.id,kind:'hooks',count:positions.length,
    bbox:[668,247,920,278],hookCenters:positions};
  layout.accessories.push(row);
  const {scene}=compileWebModel(compileFastCasework({layout,brief}).spec);
  const hooks=scene.solids!.filter(part=>part.name.startsWith('Крючок ')).sort((a,b)=>a.min[0]-b.min[0]);
  expect(hooks).toHaveLength(positions.length);
  for(const [i,part] of hooks.entries()){
    expect((part.min[0]+part.max[0])/2).toBeCloseTo((positions[i]-body.bbox[0])*1540/(body.bbox[2]-body.bbox[0]),2);
  }
  row.hookCenters=[row.bbox[0],...positions.slice(1)];
  expect(()=>compileFastCasework({layout,brief})).toThrow(/крючки не помещаются/u);
});

function relative(part: { min: Vec3; max: Vec3 }, yaw: 0|90|180|270, elevation: number) {
  const inverse = (360-yaw) % 360 as 0|90|180|270;
  const points = [part.min,part.max].map(([x,y,z])=>rotateY([x,y-elevation,z], yawMatrix(inverse)));
  return { min: points[0].map((n,i)=>Math.min(n,points[1][i])), max: points[0].map((n,i)=>Math.max(n,points[1][i])) };
}

describe('Подвесной корпус с карманом в двойной стенке', () => {
  it.each([
    { w: 1540, h: 2280, d: 490, yaw: 0, setback: 72, seatDepth: 235 },
    { w: 1810, h: 2510, d: 550, yaw: 90, setback: 92, seatDepth: 270 },
    { w: 1690, h: 2410, d: 505, yaw: 180, setback: 81, seatDepth: 240 },
  ] as const)('выдерживает сечение, посадку и ход ящика при $yaw°', item => {
    const { w,h,d,yaw,setback,seatDepth } = item;
    const result = compileFastCasework({ layout: fixture(w,h,d,yaw,setback,seatDepth), brief });
    const {scene,glb} = compileWebModel(result.spec);
    expect(scene.bounds.min[1]).toBe(130);
    expect(scene.bounds.max[1] - scene.bounds.min[1]).toBe(h);
    expect(scene.panels.some(part=>part.role==='plinth')).toBe(false);
    expect(result.spec.modules.every(module=>module.y===130 && module.plinth===0 && !module.hanging)).toBe(true);
    expect(result.checks).toContainEqual(expect.objectContaining({ label:'Низ корпуса от пола', expected:130, actual:130 }));

    const front = scene.panels.find(part=>part.name==='Передняя стенка кармана')!;
    const rear = scene.panels.find(part=>part.name==='Задняя стенка кармана')!;
    const lower = scene.panels.find(part=>part.name==='Нижний откос кармана')!;
    const liner = scene.panels.filter(part=>part.name.includes('откос кармана'));
    expect([front,rear,...liner].every(part=>part.materialId==='front-oak-veneer-19')).toBe(true);
    expect(front.contours).toHaveLength(2);
    const [outer, aperture] = front.contours!.map(sample);
    const center: [number,number] = [0,1].map(axis=>aperture.reduce((sum,point)=>sum+point[axis],0)/aperture.length) as [number,number];
    expect(inLoop(center,outer)).toBe(true);
    expect(inLoop(center,aperture)).toBe(true);
    expect(inLoop([4,4],aperture)).toBe(false);

    const a=relative(front,yaw,130), b=relative(rear,yaw,130), c=relative(lower,yaw,130);
    expect(b.min[2]-a.min[2]).toBeCloseTo(setback,3);
    expect(c.min[2]).toBeCloseTo(a.max[2],3);
    expect(c.max[2]).toBeCloseTo(b.min[2],3);
    expect(c.max[1]-c.min[1]).toBeCloseTo(19,3);
    expect(c.max[0]-c.min[0]).toBeLessThan((a.max[0]-a.min[0])*.9);
    expect(scene.panels.filter(part=>part.role==='shelf')).toHaveLength(1);
    expect(scene.panels.some(part=>part.id.includes('return-edge'))).toBe(false);
    expect(scene.panels.some(part=>part.id.includes('separate'))).toBe(true);

    const cushion=relative(scene.solids!.find(part=>part.role==='seat')!,yaw,130);
    expect(cushion.max[2]).toBeCloseTo(a.min[2],3);
    expect(cushion.max[2]-cushion.min[2]).toBeCloseTo(seatDepth,3);
    expect(cushion.max[1]-cushion.min[1]).toBeCloseTo(48,3);
    expect(cushion.max[0]-cushion.min[0]).toBeCloseTo(375,3);
    const support = scene.panels.filter(part=>part.role==='partition').map(part=>relative(part,yaw,130)).find(part=>
      Math.abs(part.max[1]-cushion.min[1])<.01 && part.min[0]<=cushion.min[0] && part.max[0]>=cushion.max[0] && part.min[2]<=cushion.min[2]);
    expect(support).toBeDefined();
    const lighting=relative(scene.solids!.find(part=>part.role==='lighting')!,yaw,130);
    expect(lighting.min[2]).toBeCloseTo(a.max[2],3);
    expect(lighting.max[2]).toBeLessThan(b.min[2]);

    const drawers=scene.motions!.filter(motion=>motion.kind==='drawer');
    expect(drawers).toHaveLength(1);
    expect(scene.motionWarnings?.some(warning=>warning.motionId===drawers[0].id) ?? false).toBe(false);
    const slide = drawers[0].tracks[0];
    expect(slide.type).toBe('slide');
    if(slide.type!=='slide')throw Error('Expected drawer travel');
    const moving = scene.panels.filter(part=>slide.partIds.includes(part.id)).map(part=>relative(part,yaw,130));
    expect(moving).toHaveLength(6);
    expect(moving.every(part=>part.max[1]<=cushion.min[1])).toBe(true);
    expect(Math.hypot(...slide.offset)).toBeGreaterThan(40);
    expect(glb.subarray(0,4).toString('ascii')).toBe('glTF');
    if(hasB3dExporter){
      const native=exportB3dForTest(scene);
      expect(native.some(object=>String(child(object,'Name')?.value)==='Передняя стенка кармана')).toBe(true);
      expect(native.some(object=>String(child(object,'Name')?.value)==='Нижний откос кармана')).toBe(true);
    }
  });

  it('оставляет полный проём поперёк отсека между изготовляемыми верхом и низом пласти', () => {
    const panels=buildPocketLining({ id:'lining',groupId:'inside',owner:{x:17,y:120,z:49,yaw:270},
      cover:{left:4,right:504,bottom:40,top:740},openings:[{id:'pocket',bounds:{left:4,right:504,bottom:320,top:460}}],
      frontFace:230,rearFace:310,thickness:19,materialId:'front-oak-veneer-19' });
    expect(panels.filter(part=>part.name==='Передняя стенка кармана')).toHaveLength(2);
    expect(panels.filter(part=>part.name.includes('откос кармана')).map(part=>part.name)).toEqual(['Нижний откос кармана','Верхний откос кармана']);
    expect(panels.every(part=>part.role!=='shelf')).toBe(true);
  });

  it('задаёт конструкцию облицовки по ширине перемычки и сохраняет заказанный цельный лист', () => {
    const base = { id:'lining',groupId:'inside',owner:{x:0,y:0,z:0,yaw:0 as const},
      cover:{left:4,right:504,bottom:40,top:740},frontFace:230,rearFace:310,thickness:19,materialId:'front-oak-veneer-19',
      openings:[{id:'pocket',bounds:{left:8,right:460,bottom:320,top:460}}] };
    const build = (input: Parameters<typeof buildPocketLining>[0]) => buildPocketLining(input).filter(p=>p.name==='Передняя стенка кармана');
    const pieces = build(base);
    expect(pieces.map(part=>[part.x,part.y,part.uSize,part.vSize])).toEqual([
      [4,40,500,280],[4,320,4,140],[460,320,44,140],[4,460,500,280],
    ]);
    const [namedSheet] = build({...base,construction:'single'});
    expect(namedSheet.contours?.map(loop=>loop.length)).toEqual([4,4]);
    const strong = {...base,openings:[{id:'pocket',bounds:{left:40,right:460,bottom:320,top:460}}]};
    expect(build(strong)).toHaveLength(1);
    expect(build(strong)[0].contours?.map(loop=>loop.length)).toEqual([4,4]);
    expect(build({...strong,construction:'assembled'})).toHaveLength(4);
  });

  it('оценивает только видимый просвет и оставляет обычный напольный корпус без изменения позы', () => {
    const layout=fixture(1540,2280,490,0,72,225);
    const body=layout.blocks[0];
    const assumptions=new Set<string>();
    expect(resolvePhotoMount(body,2280,['Без ножек и цоколя.'],true,assumptions)).toEqual({mounting:{elevation:119,source:'visual',support:'wall'},suppressPlinth:true});
    expect([...assumptions].join(' ')).toContain('оценён по виду');
    expect(resolvePhotoMount(body,2280,['Шкаф стоит на полу без цоколя.'],true,new Set())).toEqual({suppressPlinth:true});
    expect(resolvePhotoMount({...body,mounting:undefined},2280,['Корпус без ножек.'],true,new Set())).toEqual({suppressPlinth:false});
  });

  it('воспроизводит видимый просвет при скрытой опоре, сохраняя высоту и геометрию закрытого корпуса', () => {
    const layout=fixture(1540,2280,490,90,72,225);
    const [body]=layout.blocks;
    body.dimensions!.plinthMm=undefined;
    body.observedClosureBottom=890;
    body.mounting={support:'unknown',gap:[100,920,940,964],evidence:'visual'};
    const brief='Шкаф с открытой нишей. Открытая часть — шпон дуба. Выдвижные ящики: 1 шт — BOYARD СТАРТ. LED 3000 К.';
    const result=compileFastCasework({layout,brief});
    const {scene}=compileWebModel(result.spec);
    expect(scene.bounds.min[1]).toBe(119);
    expect(scene.bounds.max[1]-scene.bounds.min[1]).toBe(2280);
    expect(scene.panels.some(part=>part.role==='plinth')).toBe(false);
    expect(scene.solids?.some(part=>part.role==='leg')).toBe(false);
    expect(result.spec.modules.every(module=>module.y===119 && !module.hanging)).toBe(true);
    const assumptions=result.spec.assumptions.join('\n');
    expect(assumptions).toContain('Просвет под корпусом около 119 мм оценён по снимку, способ опоры скрыт.');
    expect(assumptions).not.toMatch(/подвесн|высота цоколя .* оценена/iu);

    delete body.mounting.gap;
    const sketch=compileFastCasework({layout,brief});
    const actual=compileWebModel(sketch.spec).scene;
    expect(actual.bounds.min[1]).toBe(0);
    expect(actual.panels.some(part=>part.role==='plinth')).toBe(false);
    expect(sketch.spec.assumptions.join('\n')).toContain('Просвет и способ опоры на снимке не определены.');
  });

  it('сохраняет подтверждённую опору и размер цоколя при противоречащем визуальном просвете', () => {
    const layout=fixture(1540,2280,490,0,72,225);
    const [body]=layout.blocks;
    const gap=[100,920,940,964] as [number,number,number,number];
    for(const support of ['floor','plinth'] as const) {
      body.mounting={support,gap,evidence:'visual'};
      const found=resolvePhotoMount(body,2280,[],true,new Set());
      expect(found.mounting).toBeUndefined();
      expect(found.suppressPlinth).toBe(false);
    }
    body.mounting={support:'unknown',gap,evidence:'visual'};
    const withBase=compileFastCasework({layout,brief:'Шкаф под шпон дуба. Высота цоколя 85 мм.'});
    const {scene}=compileWebModel(withBase.spec);
    expect(scene.bounds.min[1]).toBe(0);
    expect(scene.panels.find(part=>part.role==='plinth')?.max[1]).toBe(85);
    expect(withBase.spec.assumptions.join('\n')).not.toContain('Просвет под корпусом');

    body.mounting={support:'wall',gap,evidence:'visual'};
    const floor=compileFastCasework({layout,brief:'Шкаф стоит на полу без цоколя.'});
    expect(compileWebModel(floor.spec).scene.bounds.min[1]).toBe(0);
    expect(floor.spec.modules.every(module=>module.plinth===0)).toBe(true);

    body.mounting={support:'floor',gap,evidence:'visual'};
    expect(resolvePhotoMount(body,2280,['Низ шкафа 140 мм от пола.'],true,new Set()).mounting)
      .toEqual({elevation:140,source:'user',support:'unknown'});
  });

  it('отклоняет заданный проём, который оставит сиденье без места', () => {
    expect(()=>compileFastCasework({layout:fixture(1540,2280,400,0,170,250),brief})).toThrow(/глубину кармана или сиденья/u);
  });

  it('проверяет полезную глубину сиденья после двойной стенки и сохраняет подписанные 400 мм', () => {
    const withBench = (depth:number, seatDepth?:number) => {
      const layout=fixture(1540,2280,depth,0,72,seatDepth??250);
      if(seatDepth===undefined) delete layout.accessories.find(part=>part.kind==='seat')!.depthMm;
      layout.accessories.push({id:'coat-hooks',parentId:layout.blocks[0].id,kind:'hooks',bbox:[690,250,876,281],count:2});
      return layout;
    };
    const input=(depth:number,seatDepth?:number)=>({layout:withBench(depth,seatDepth),brief});
    expect(()=>compileFastCasework(input(400),{verifySeatClearance:true})).toThrow(/При глубине корпуса 400 мм.*Нужно 360 мм/u);
    expect(()=>compileFastCasework(input(400,360),{verifySeatClearance:true})).toThrow(/При глубине корпуса 400 мм.*Нужно 360 мм/u);
    const short=compileWebModel(compileFastCasework(input(400,250),{verifySeatClearance:true}).spec).scene;
    const seat=short.solids!.find(part=>part.role==='seat')!;
    expect(short.bounds.max[2]-short.bounds.min[2]).toBe(400);
    expect(seat.max[2]-seat.min[2]).toBeCloseTo(250,3);
    const comfortable=compileWebModel(compileFastCasework(input(510),{verifySeatClearance:true}).spec).scene;
    const cushion=comfortable.solids!.find(part=>part.role==='seat')!;
    expect(cushion.max[2]-cushion.min[2]).toBeGreaterThanOrEqual(360);
  });

  it('привязывает ряд у перспективного края ниши к её реальной стенке и проверяет габарит целиком', () => {
    const layout = fixture(1540,2280,490,0,72,235);
    const [body] = layout.blocks;
    for (const face of body.faces.filter(face=>face.kind==='open')) face.bbox[2]=882;
    layout.accessories.push({id:'edge-hooks',parentId:body.id,kind:'hooks',bbox:[867,223,908,271],count:5});
    const run = (layout: FastPerception) => compileFastCasework({layout,brief,requestText:'Габариты изделия 1540 × 2280 × 490 мм.'});
    const result = run(layout);
    const {scene} = compileWebModel(result.spec);
    expect(scene.bounds.max.map((max, axis)=>max-scene.bounds.min[axis])).toEqual([1540,2280,490]);
    expect(result.checks.filter(check=>check.label.startsWith('Полна')).map(check=>[check.expected,check.actual]))
      .toEqual([[1540,1540],[2280,2280],[490,490]]);
    expect(scene.panels.some(part=>part.name==='Планка вешалки')).toBe(false);
    const hooks=scene.solids!.filter(part=>part.name.startsWith('Крючок '));
    expect(hooks).toHaveLength(5);
    const plane=scene.panels.find(part=>part.name==='Передняя стенка кармана' && part.min[1]<hooks[0].min[1] && part.max[1]>hooks[0].max[1])!;
    expect(hooks.every(part=>part.moduleId===body.id && Math.abs(part.max[2]-plane.min[2])<.002 &&
      part.min[0]>=plane.min[0] && part.max[0]<=plane.max[0])).toBe(true);

    const outsideNiche = structuredClone(layout);
    outsideNiche.accessories.at(-1)!.bbox=[250,223,340,271];
    expect(()=>run(outsideNiche)).toThrow(/Уточните опору крючков.*облицовке ниши.*отдельной доске.*соседней стене/u);
    const falseBacking = structuredClone(layout);
    falseBacking.accessories.push({id:'detached-error',parentId:body.id,kind:'panel',bbox:[230,226,460,312]});
    expect(()=>run(falseBacking)).toThrow(/выходит за заднюю плоскость корпуса/u);
  });

  it('оставляет отдельную стеновую сборку слева и проверяет согласованный корпус отдельно', () => {
    const layout = fixture(1540,2280,490,0,72,235);
    const [body] = layout.blocks;
    layout.accessories.push(
      {id:'left-slats',parentId:body.id,kind:'slats',bbox:[9,185,87,578],count:5},
      {id:'wall-hooks',parentId:'left-slats',kind:'hooks',bbox:[17,270,80,290],count:2},
    );
    const result=compileFastCasework({layout,brief,requestText:'Габариты изделия 1540 × 2280 × 490 мм.'});
    const {scene}=compileWebModel(result.spec);
    const wall=scene.panels.find(part=>part.id==='left-slats/panel')!;
    expect(wall.min[0]).toBeCloseTo((9-100)*1540/840,2);
    expect(wall.max[0]).toBeCloseTo((87-100)*1540/840,2);
    expect(wall.moduleId).toBe('left-slats-panel-assembly');
    expect(scene.panels.filter(part=>part.id.startsWith('left-slats-slat-'))).toHaveLength(5);
    expect(scene.solids?.filter(part=>part.moduleId===wall.moduleId&&part.name.startsWith('Крючок '))).toHaveLength(2);
    expect(scene.panels.some(part=>part.name==='Планка вешалки')).toBe(false);
    expect(result.checks.filter(check=>check.label.startsWith('Полна')).map(check=>[check.expected,check.actual]))
      .toEqual([[1540,1540],[2280,2280],[490,490]]);
  });

  it('сохраняет оптический центр крючков при ограничении их эскизной высоты',()=>{
    const bodyHeight=2280, layout=fixture(1540,bodyHeight,490,0,72,235);
    const [body]=layout.blocks, bbox:[number,number,number,number]=[690,257,900,325];
    layout.accessories.push({id:'hooks-in-lining',parentId:body.id,kind:'hooks',bbox,count:3});
    const {scene}=compileWebModel(compileFastCasework({layout,brief}).spec);
    const row=scene.solids!.filter(solid=>/^Крючок \d/u.test(solid.name));
    const mid=130+bodyHeight*(body.bbox[3]-(bbox[1]+bbox[3])/2)/(body.bbox[3]-body.bbox[1]);
    expect(row).toHaveLength(3);
    expect(row.every(hook=>Math.abs((hook.min[1]+hook.max[1])/2-mid)<.1)).toBe(true);
    expect(row.every(hook=>Math.abs(hook.max[1]-hook.min[1]-70)<.1)).toBe(true);
  });

  it('сводит два чтения одного освещённого проёма и сохраняет привязки подсветки и откоса', () => {
    const layout = fixture(1540,2280,490,0,72,235);
    const [body] = layout.blocks;
    body.pockets = [
      { id:'frame-reading',shape:'inset',opening:[692,589,930,658],evidence:'visual',
        wallFront:[642,100,937,780],back:[700,600,921,652] },
      { id:'lit-reading',shape:'inset',opening:[694,590,933,659],evidence:'visual' },
    ];
    layout.accessories.find(item=>item.kind==='light')!.pocketId='lit-reading';
    layout.accessories.find(item=>item.id==='return-edge')!.pocketId='lit-reading';
    const result=compileFastCasework({layout,brief});
    const {scene}=compileWebModel(result.spec);
    const sills=scene.panels.filter(part=>part.name==='Нижний откос кармана');
    expect(sills).toHaveLength(1);
    expect(sills[0].id).toContain('frame-reading');
    const rear=scene.panels.find(part=>part.name==='Задняя стенка кармана')!;
    expect(sills[0].max[0]).toBeCloseTo(rear.max[0], 3);
    expect(scene.panels.some(part=>part.name==='Правый откос кармана')).toBe(false);
    const lights=scene.solids!.filter(part=>part.role==='lighting');
    expect(lights).toHaveLength(1);
    expect(lights[0].min[2]).toBeCloseTo(sills[0].min[2],3);
    expect(scene.panels.some(part=>part.id.includes('return-edge'))).toBe(false);

    expect(()=>compileFastCasework({layout,brief:brief+' Два отдельных проёма в передней стенке.'}))
      .toThrow(/пересекает соседний проём/u);
    for(const [index,pocket] of body.pockets.entries()){
      pocket.evidence='brief';
      pocket.setbackMm=65+15*index;
    }
    expect(()=>compileFastCasework({layout,brief})).toThrow(/разные отступы/u);
  });

  it('сохраняет два физически разных внутренних проёма и разделяющий их простенок', () => {
    const layout=fixture(1540,2280,490,0,72,235);
    layout.blocks[0].pockets=[
      {id:'left-opening',shape:'inset',opening:[662,583,752,656],evidence:'visual'},
      {id:'right-opening',shape:'inset',opening:[804,585,919,664],evidence:'visual'},
    ];
    layout.accessories=layout.accessories.filter(item=>item.kind!=='light'&&item.id!=='return-edge');
    const {scene}=compileWebModel(compileFastCasework({layout,brief:brief.replace(' LED 3000 К.','')}).spec);
    const sills=scene.panels.filter(part=>part.name==='Нижний откос кармана');
    expect(sills).toHaveLength(2);
    expect(sills[1].min[0]-sills[0].max[0]).toBeGreaterThan(38);
  });

  it('разрешает пересечение визуальных рамок по подтверждённой подсветке и нижнему откосу', () => {
    const layout = fixture(1540,2280,490,0,72,235);
    const [body] = layout.blocks;
    body.pockets = [
      { id:'loose-box',shape:'inset',opening:[665,561,929,711],evidence:'visual' },
      { id:'lit-opening',shape:'inset',opening:[694,588,910,659],evidence:'visual',back:[698,595,904,652] },
    ];
    for (const part of layout.accessories.filter(item=>item.id==='return-edge'||item.kind==='light')) part.pocketId='lit-opening';
    const {spec} = compileFastCasework({layout,brief});
    const {scene,glb} = compileWebModel(spec);
    const sills = scene.panels.filter(part=>part.name==='Нижний откос кармана');
    expect(sills.map(part=>part.id)).toEqual([expect.stringContaining('lit-opening')]);
    const front = scene.panels.find(part=>part.name==='Передняя стенка кармана')!;
    expect(front.contours).toHaveLength(2);
    const seat = scene.solids!.find(part=>part.role==='seat')!;
    const light = scene.solids!.find(part=>part.role==='lighting')!;
    expect(seat.max[2]).toBeCloseTo(front.min[2],3);
    expect(sills[0].max[1]-seat.max[1]).toBeGreaterThan(19);
    expect(light.min[2]).toBeCloseTo(front.max[2],3);
    expect(scene.motions?.filter(move=>move.kind==='drawer')).toHaveLength(1);
    expect(spec.assumptions.join(' ')).toMatch(/удалось определить отдельные границы/u);
    expect(glb.toString('ascii',0,4)).toBe('glTF');
    if (hasB3dExporter) {
      const panel=exportB3dForTest(scene).find(part=>child(part,'Name')?.value==='Передняя стенка кармана')!;
      expect((child(panel,'Contour').value as Buffer).readUInt32LE(0)).toBe(8);
    }
  });

  it('оставляет рабочую секцию при неподтверждённом пересечении и отклоняет те же заданные проёмы', () => {
    const layout = fixture(1540,2280,490,0,72,235);
    const [body] = layout.blocks;
    body.pockets = [
      { id:'first-box',shape:'inset',opening:[661,596,825,697],evidence:'visual' },
      { id:'second-box',shape:'inset',opening:[773,615,915,719],evidence:'visual' },
    ];
    layout.accessories = layout.accessories.filter(item=>item.kind!=='light'&&item.id!=='return-edge');
    const {spec} = compileFastCasework({layout,brief});
    const {scene} = compileWebModel(spec);
    expect(scene.panels.some(part=>part.name==='Передняя стенка кармана')).toBe(false);
    expect(scene.panels.some(part=>part.name==='Отделка открытой ниши')).toBe(true);
    expect(scene.solids?.filter(part=>part.role==='seat')).toHaveLength(1);
    expect(scene.solids?.filter(part=>part.role==='lighting')).toHaveLength(1);
    expect(scene.motions?.filter(move=>move.kind==='drawer')).toHaveLength(1);
    expect(spec.assumptions.join(' ')).toMatch(/границы кармана по снимку не подтверждены/iu);

    for (const pocket of body.pockets) pocket.evidence='brief';
    expect(()=>compileFastCasework({layout,brief})).toThrow(/пересекает соседний проём/u);
  });

  it('сохраняет точную чистую ширину, высоту и нижнюю отметку проёма', () => {
    const layout=fixture(1540,2280,490,0,72,235);
    layout.blocks[0].pockets![0].evidence='visual';
    const {scene}=compileWebModel(compileFastCasework({layout,
      brief:brief+' Чистая ширина проёма кармана 345 мм. Высота проёма кармана 160 мм. Низ кармана 900 мм от пола.'}).spec);
    const sill=scene.panels.find(part=>part.name==='Нижний откос кармана')!;
    const header=scene.panels.find(part=>part.name==='Верхний откос кармана')!;
    expect(sill.max[0]-sill.min[0]).toBeCloseTo(345,3);
    expect(sill.max[1]).toBe(900);
    expect(header.min[1]-sill.max[1]).toBe(160);
    expect(()=>compileFastCasework({layout,brief:brief+' Чистая ширина проёма кармана 2000 мм.'}))
      .toThrow(/выходит за облицовку/u);
  });

  it('ставит отдельные опоры под обычным шкафом и оставляет подвесный вариант без ножек', () => {
    const layout: FastPerception = { visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{
      id:'small-cabinet',kind:'cabinet',bbox:[65,95,925,880],dimensions:{widthMm:840,heightMm:900,depthMm:410,yaw:90,plinthMm:45},
      mounting:{support:'legs',evidence:'visual',gap:[65,880,925,977]},faces:[{kind:'door',bbox:[68,99,922,877],count:2,repeat:'x',
        pull:{kind:'bar',form:'projecting',bbox:[448,373,466,599]}}],
    }] };
    const text='Габариты шкафа 840 × 900 × 410 мм. Шкаф на ножках высотой 120 мм. Накладные ручки как на фото.';
    const result=compileFastCasework({layout,brief:text});
    const {scene,glb}=compileWebModel(result.spec);
    const bottom=scene.panels.find(part=>part.role==='bottom')!;
    const legs=scene.solids!.filter(part=>part.role==='leg');
    expect(legs).toHaveLength(4);
    expect(legs.every(part=>part.moduleId===bottom.moduleId && !part.sku && Math.abs(part.min[1])<.01 && Math.abs(part.max[1]-120)<.01)).toBe(true);
    expect(bottom.min[1]).toBe(120);
    expect(legs.every(part=>[0,2].every(axis=>part.min[axis]>bottom.min[axis] && part.max[axis]<bottom.max[axis]))).toBe(true);
    expect(scene.bounds.max.map((max,i)=>Math.round(max-scene.bounds.min[i]))).toEqual([410,900,840]);
    expect(scene.panels.some(part=>part.role==='plinth')).toBe(false);
    expect(scene.solids!.some(part=>part.role==='handle')).toBe(true);
    expect(result.spec.assumptions.join(' ')).toContain('четыре эскизные опоры');
    expect(result.checks).toContainEqual(expect.objectContaining({label:'Высота ножек',expected:120,actual:120}));
    expect(glb.subarray(0,4).toString('ascii')).toBe('glTF');
    if(hasB3dExporter) expect(exportB3dForTest(scene).filter(object=>String(child(object,'Name')?.value)==='Эскизная ножка')).toHaveLength(4);

    const observed=compileFastCasework({layout,brief:'Шкаф с габаритами 840 × 900 × 410 мм.'});
    const visual=compileWebModel(observed.spec).scene;
    expect(visual.panels.find(part=>part.role==='bottom')?.min[1]).toBe(99);
    expect(observed.spec.assumptions.join(' ')).toContain('99 мм оценена по снимку');

    const wall=compileFastCasework({layout,brief:'Подвесной шкаф 840 × 900 × 410 мм, без ножек и цоколя. Низ шкафа 120 мм от пола.'});
    const hanging=compileWebModel(wall.spec).scene;
    expect(hanging.bounds.min[1]).toBe(120);
    expect(hanging.bounds.max[1]).toBe(1020);
    expect(hanging.solids?.some(part=>part.role==='leg') ?? false).toBe(false);
  });

  it.each([true,false])('разделяет объединённый проём и сиденье при наличии старого box=%s и сохраняет отдельную полку', legacy => {
    const initial = fixture(1540,2280,490,0,72,235);
    const [block] = initial.blocks;
    block.faces[2].bbox[3] = 814;
    block.pockets = legacy ? [{id:'legacy-opening',shape:'inset',opening:[642,588,940,814],evidence:'brief'}] : undefined;
    initial.accessories = initial.accessories.filter(addon=>addon.id!=='return-edge');
    const lamp = initial.accessories.find(addon=>addon.kind==='light')!;
    lamp.pocketId = undefined;
    initial.accessories.push({id:'header-alias',parentId:block.id,kind:'shelf',bbox:[685,580,917,602]},
      {id:'seat-alias',parentId:block.id,kind:'shelf',bbox:[667,772,924,800]});
    const instruction = brief + ' В толще двойной стенки карман с подсветкой, убери выступающую полку. Сиденье у передней плоскости.';
    const result = compileFastCasework({layout:initial,brief:instruction});
    const {scene} = compileWebModel(result.spec);
    const seat=scene.solids!.find(part=>part.role==='seat')!;
    const sill=scene.panels.find(part=>part.name==='Нижний откос кармана')!;
    const header=scene.panels.find(part=>part.name==='Верхний откос кармана')!;
    const face=scene.panels.find(part=>part.name==='Передняя стенка кармана')!;
    expect(sill.max[1]-seat.max[1]).toBeGreaterThan(40);
    expect(header.min[1]-sill.max[1]).toBeGreaterThan(40);
    expect(seat.max[2]).toBeCloseTo(face.min[2],3);
    expect(seat.max[1]-seat.min[1]).toBeCloseTo(48,3);
    expect(seat.max[2]-seat.min[2]).toBeCloseTo(235,3);
    expect(scene.panels.filter(part=>part.role==='shelf').map(part=>part.id)).toEqual([expect.stringContaining('separate')]);
    expect(result.spec.assumptions.some(value=>/Нижний откос кармана принят для эскиза/u.test(value))).toBe(true);
  });

  it('использует отдельную линию откоса и уступает явно указанным отметке и высоте', () => {
    const bounds = {left:0,right:420,bottom:180,top:660};
    const cushion = {left:20,right:400,bottom:180,top:275};
    const assumptions = new Set<string>();
    const request = {id:'cutout',bounds,cover:{...bounds,bottom:0,top:900},seats:[{bounds:cushion,observed:cushion}],wallThickness:19,elevation:120,
      markers:[{kind:'light' as const,bounds:{...bounds,bottom:646,top:660}}, {kind:'shelf' as const,bounds:{...bounds,bottom:445,top:453}}],assumptions};
    expect(fitPocketAboveSeat({...request,brief:''})).toEqual({...bounds,bottom:453});
    expect([...assumptions][0]).toContain('по отдельной видимой линии');
    const explicit = fitPocketAboveSeat({...request,brief:'Низ кармана 510 мм от пола. Чистая высота проёма кармана 150 мм.'});
    expect(explicit).toEqual({...bounds,bottom:390,top:540});
    expect(()=>fitPocketAboveSeat({...request,brief:'Низ кармана 370 мм от пола.'})).toThrow(/заданный нижний откос пересекает сиденье/u);
  });
});
