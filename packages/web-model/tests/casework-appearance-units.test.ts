import { expect, it, vi } from 'vitest';
import { addObservedUnits, restorePhotographicUnits, reviewPhotographicUnitOwnership } from '../src/casework-appearance-units.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { reconcileNamedMirrorFacades } from '../src/fast-casework-observation.js';
import { readFastPerception, type FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';
import { withTurnCheckpoints } from '../src/validated-step-cache.js';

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

it('перепроверяет вложенную секцию в исходном кадре и восстанавливает владельца без потери наблюдений',async()=>{
  const original=restorePhotographicUnits(annotated,[1600,1780])!;
  const [first,second]=original.blocks;
  const drawers:FastPerception['blocks'][number]={id:'drawers',kind:'cabinet',bbox:[225,703,375,909],
    faces:[{kind:'drawer',count:2,repeat:'y',bbox:[225,703,375,909],finish:'front-graphite'}]};
  const oversized:FastPerception={...original,blocks:[{...first,faces:first.faces.filter(face=>face.kind!=='drawer')},drawers,second],
    accessories:[...original.accessories,{id:'inside-panel',parentId:'drawers',kind:'panel',bbox:[254,710,344,728]}]};
  const views=[{image:1,widthMm:1600,heightMm:2400,depthMm:430,bounds:{left:20,right:410,top:12,bottom:550}},
    {image:1,widthMm:1780,heightMm:2400,depthMm:440,bounds:{left:480,right:920,top:12,bottom:550}}];
  const supplied=[1,2,3].map(image=>({mimeType:'image/png' as const,data:Buffer.from(String(image)).toString('base64')}));
  const call=vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify({status:'associated',
    sections:[{sectionId:'drawers',ownerId:first.id,edge:[[228,908],[373,909]]}]})});
  const values=new Map<string,unknown>(),save=vi.fn(async()=>{});
  const before=structuredClone(oversized);
  expect(restorePhotographicUnits(oversized,views.map(view=>view.widthMm))).toBeUndefined();
  const run=()=>withTurnCheckpoints({values,save},()=>reviewPhotographicUnitOwnership(
    {text:'Прихожая из двух корпусов по чертежу.',images:supplied},oversized,views,{call,session:'oversized',deadline:Infinity}));
  const reviewed=await run(),cached=await run();
  expect(cached).toEqual(reviewed);
  expect(call).toHaveBeenCalledTimes(1);
  const [[request,stage,policy]]=call.mock.calls;
  expect([stage,policy,request.retryConnection]).toEqual(['detail','split',false]);
  expect(request.messages[1].content.slice(1)).toEqual([{type:'image_url',image_url:{url:'data:image/png;base64,Mg=='}}]);
  expect(request.messages[1].content[0].text).toContain('"widthMm":1780');
  expect(reviewed).toEqual({layout:{...oversized,blocks:[{...oversized.blocks[0],faces:[...oversized.blocks[0].faces,...drawers.faces]},second],
    accessories:[...original.accessories,{...oversized.accessories.at(-1),parentId:first.id}]}});
  expect(oversized).toEqual(before);
});

it('сохраняет самостоятельный корпус и спрашивает о нём, когда принадлежность нельзя подтвердить',async()=>{
  const detached:FastPerception={visualImage:2,sources:[{image:1,role:'drawing'},{image:2,role:'appearance'}],accessories:[],blocks:[
    {id:'dresser',kind:'cabinet',bbox:[25,160,420,708],faces:[{kind:'drawer',bbox:[25,160,420,708]}]},
    {id:'low',kind:'cabinet',bbox:[460,415,861,708],faces:[{kind:'door',bbox:[460,415,861,708]}]},
    {id:'extra',kind:'cabinet',bbox:[870,320,998,708],dimensions:{widthMm:240,heightMm:690},
      faces:[{kind:'open',bbox:[870,320,998,708]}]},
  ]};
  const views=[{image:1,widthMm:850,heightMm:1200,depthMm:430,bounds:{left:0,right:440,top:0,bottom:560}},
    {image:1,widthMm:890,heightMm:640,depthMm:430,bounds:{left:440,right:890,top:330,bottom:560}}];
  const input={text:'Комод и тумба по размерному чертежу.',images:[{mimeType:'image/png' as const,data:'YQ=='},
    {mimeType:'image/png' as const,data:'Yg=='}]};
  for(const [answer,reason] of [
    [{status:'associated',sections:[{sectionId:'extra',ownerId:'low',edge:[[871,331],[871,699]]}]},'секция справа'],
    [{status:'unresolved',reason:'independent',sectionId:'extra'},'Отдельный блок справа'],
  ] as const){
    const call=vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify(answer)});
    const result=await reviewPhotographicUnitOwnership(input,detached,views,{call,session:'independent',deadline:Infinity});
    expect(call).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('layout');
    expect(result).toMatchObject({question:expect.stringContaining(reason)});
    expect(result).toMatchObject({question:expect.stringContaining('850 × 1200 × 430 мм и 890 × 640 × 430 мм')});
  }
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
