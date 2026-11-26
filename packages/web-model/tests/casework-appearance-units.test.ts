import { expect, it } from 'vitest';
import { addObservedUnits, restorePhotographicUnits } from '../src/casework-appearance-units.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { reconcileNamedMirrorFacades } from '../src/fast-casework-observation.js';
import { readFastPerception, type FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

const annotated:FastPerception={visualImage:2,sources:[{image:1,role:'drawing'},{image:2,role:'appearance'}, {image:3,role:'specification'}],
  blocks:[{id:'row',kind:'composition',bbox:[60,200,960,920],faces:[
    {kind:'door',bbox:[60,200,215,920]}, {kind:'drawer',bbox:[215,690,390,920]},
    {kind:'mirror',bbox:[600,200,780,920]}, {kind:'door',bbox:[780,200,960,920]},
  ]}],accessories:[{id:'slats',parentId:'row',kind:'slats',bbox:[220,210,382,683]},
    {id:'hooks',parentId:'slats',kind:'hooks',bbox:[240,400,372,440],count:4}]};

it('разделяет только независимые физически видимые группы и сохраняет дочерние детали',()=>{
  const before=structuredClone(annotated);
  const restored=restorePhotographicUnits(annotated,[1600,1780]);
  expect(restored?.blocks.map(b=>[b.id,b.faces.map(face=>face.kind)])).toEqual([['row-1',['door','drawer']],['row-2',['mirror','door']]]);
  expect(restored?.accessories.map(part=>[part.id,part.parentId])).toEqual([['slats','row-1'],['hooks','slats']]);
  expect(restored?.sources).toEqual(before.sources);
  const continuous=structuredClone(annotated);
  continuous.blocks[0].faces.push({kind:'fixed',bbox:[385,200,610,910]});
  expect(restorePhotographicUnits(continuous,[1600,1780])).toBeUndefined();
  expect(annotated).toEqual(before);
});

it('keeps the fronts and accessory ownership of a nested section when the drawing identifies two outer cases',()=>{
  const two=restorePhotographicUnits(annotated,[1600,1780])!;
  const [first,second]=two.blocks;
  const drawers=first.faces.filter(face=>face.kind==='drawer');
  const combined:FastPerception={...two,blocks:[{...first,faces:first.faces.filter(face=>face.kind!=='drawer')},
    {id:'drawers',kind:'cabinet',bbox:drawers[0].bbox,faces:drawers},second],
    accessories:[...two.accessories,{id:'nested-handle-row',kind:'panel',parentId:'drawers',bbox:drawers[0].bbox}]};
  const result=restorePhotographicUnits(combined,[1600,1780]);
  expect(result?.blocks).toEqual(two.blocks);
  expect(result?.accessories.at(-1)?.parentId).toBe(first.id);
  expect(result?.accessories.find(part=>part.id==='hooks')?.parentId).toBe('slats');
  const distinct=structuredClone(combined);
  distinct.blocks[1].dimensions={widthMm:700,heightMm:440};
  expect(restorePhotographicUnits(distinct,[1600,1780])).toBeUndefined();
  const independent=structuredClone(combined);
  independent.blocks[0].faces.push({kind:'open',bbox:drawers[0].bbox});
  expect(restorePhotographicUnits(independent,[1600,1780])).toBeUndefined();
});

it('дополняет только независимую часть, не изменяя уже прочитанные фасады',()=>{
  const split=restorePhotographicUnits(annotated,[1600,1780])!;
  const first={...split,blocks:split.blocks.slice(0,1)}, later={...split,blocks:split.blocks.slice(1),accessories:[]};
  expect(addObservedUnits(first,later,2)).toEqual(split);
  expect(addObservedUnits(first,first,2)).toBeUndefined();
});

it('сохраняет полные видимые блоки при необязательном шуме, проверяет координаты исходного номера',()=>{
  const raw={blocks:[{id:'unit',kind:'cabinet',bbox:[[100,120],[650,700]],dimensions:{floorElevationMm:999},
    faces:[{kind:'door',count:2,bbox:{left:100,top:120,right:650,bottom:700},finish:'Лишняя гипотеза'}]}]};
  const sizes=[{width:900,height:800},{width:900,height:800},{width:100,height:100}];
  const opts={purpose:'appearance-only' as const,knownSources:annotated.sources,knownUnitCount:2,acceptIncompleteUnits:true};
  const read=(value:unknown)=>readFastPerception({images:[{}, {}, {}] as Parameters<typeof readFastPerception>[0]['images']},
    {role:'assistant',content:JSON.stringify(value)},'json',sizes,opts);
  expect(read(raw)).toMatchObject({visualImage:2,blocks:[{id:'unit',bbox:[111,150,722,875],faces:[{kind:'door',count:2}]}]});
  expect(()=>read({...raw,visualImage:3})).toThrow();
  expect(()=>read({blocks:[{...raw.blocks[0],bbox:[100,120,955,700]}]})).toThrow();
});

it('подписанное число зеркал относится к самим створкам, а не к описанному над ними ярусу',()=>{
  const shape=structuredClone(annotated);
  shape.blocks[0].faces=[
    {kind:'door',bbox:[600,201,960,350],count:2,repeat:'x',basis:'верхний ряд над зеркальными створками'},
    {kind:'door',bbox:[600,350,960,920],count:2,repeat:'x',basis:'пара зеркальных створок'},
  ];
  reconcileNamedMirrorFacades(shape,'Две зеркальные двери с торцевой ручкой.',[]);
  expect(shape.blocks[0].faces.map(f=>f.kind)).toEqual(['door','mirror']);
  expect(shape.blocks[0].faces[1].pull).toMatchObject({kind:'edge',evidence:'brief'});
});

it('отличает полный габарит изделия от номинальной глубины корпуса на чертеже',()=>{
  const layout:FastPerception={visualImage:2,sources:[{image:1,role:'drawing'},{image:2,role:'appearance'}],accessories:[],blocks:[{
    id:'shell',kind:'cabinet',bbox:[70,70,940,950],dimensions:{sourceImage:1,widthMm:800,heightMm:1000,depthMm:430},
    faces:[{kind:'door',count:2,repeat:'x',bbox:[70,70,940,950],pull:{kind:'edge',bbox:[473,420,485,860]}}],
  }]};
  const params={brief:'Шкаф по подписанному чертежу.',layout,views:[{image:1,widthMm:800,heightMm:1000,depthMm:430,
    bounds:{left:0,right:801,top:0,bottom:1001}}]};
  const proven={...params,notes:[{image:3,role:'specification' as const,subject:'Габариты изделия',transcribed:true,
    requirements:['Габариты изделия 800 × 1000 × 430 мм.'],layout:[],measured:[],uncertainty:[]}]};
  const full=compileFastCasework(proven),body=compileFastCasework({...proven,depthDatum:'closed-panels'}),legacy=compileFastCasework(params);
  const total=compileScene(full.spec).bounds, panels=compileScene(body.spec);
  expect(total.max[2]-total.min[2]).toBeCloseTo(430);
  expect(full.spec.modules[0].depth).toBeLessThan(430);
  expect(body.spec.modules[0].depth).toBe(430);
  expect(panels.bounds.max[2]-panels.bounds.min[2]).toBeGreaterThan(430);
  expect(legacy.spec.modules[0].depth).toBe(430);
});
