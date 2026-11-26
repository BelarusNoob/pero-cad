import {afterEach,expect,it,vi} from 'vitest';
import sharp from 'sharp';
import {readCasterCloseup} from '../src/caster-closeup.js';
import {designWebFurniture} from '../src/design-web-furniture.js';
import {needsCaseworkSource} from '../src/casework-construction-edit.js';
import {addPhotoCasters} from '../src/photo-casters.js';
import {groupCasterPhotos} from '../src/caster-photo-sources.js';
import {compileScene} from '../src/scene.js';
import {webSpecSchema} from '../src/spec.js';
import {makeGlb} from '../src/glb.js';
import {verifyGlbParts} from '../src/verify-glb.js';
import {verifyB3dParts} from '../src/verify-b3d.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';
import type {WebTurnInput} from '../src/planner.js';

vi.mock('../src/caster-closeup.js',()=>({readCasterCloseup:vi.fn()}));

const text='Вот крупный план колёс, сделай опоры как здесь.';
const input=():WebTurnInput=>{
  const spec=webSpecSchema.parse({version:1,name:'Тумба на колёсах',modules:[{id:'cabinet',name:'Тумба',width:480,height:630,depth:510,y:77,drawers:3}],
    solids:[{id:'other-footing',name:'Независимый образец',geometry:{kind:'revolution',height:15,bottomRadius:10,topRadius:10},x:610,y:0,z:30,materialId:'metal-stainless'}]});
  const current=addPhotoCasters(spec,compileScene(spec),[{moduleId:'cabinet',height:77}]);
  return {text,current,previousScene:compileScene(current),history:[],images:[
    {mimeType:'image/jpeg',data:'YQ==',source:'project'},
    {mimeType:'image/jpeg',data:'Yg==',source:'project'},
    {mimeType:'image/jpeg',data:'Yw==',source:'current'},
  ],caseworkSource:{brief:'Тумба на колёсах, корпус 480 × 630 × 510 мм.',layout:{visualImage:1,sources:[{image:1,role:'appearance'},
    {image:2,role:'appearance'}],blocks:[{id:'cabinet',kind:'cabinet',bbox:[100,100,910,900],faces:[{kind:'drawer',bbox:[100,100,910,900],count:3,repeat:'y'}]}],accessories:[]}}};
};

afterEach(()=>{vi.clearAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();});

it('локально заменяет комплект опор, сохраняет корпус, кинематику и порядок исходников',async()=>{
  const request=input();
  const profile={diameterMm:53,axleSpanMm:45,treadWidthMm:32,trailMm:14,plateWidthMm:38,hoodOuterRadiusMm:31,
    coverInsetMm:3.4,cap:{radiusMm:22,projectionMm:1.6}};
  vi.mocked(readCasterCloseup).mockResolvedValue({profile,views:2});
  const provider=vi.fn().mockRejectedValue(Error('Незапланированный запрос модели'));
  vi.stubGlobal('fetch',provider);
  expect(needsCaseworkSource(text)).toBe(true);
  const result=await designWebFurniture(request);
  expect(result.kind).toBe('propose');
  if(result.kind!=='propose')return;
  expect(result.execution).toBe('local-parameters');
  expect(provider).not.toHaveBeenCalled();
  expect(readCasterCloseup).toHaveBeenCalledWith(Buffer.from('c'),77,undefined);
  const before=request.previousScene!,after=compileScene(result.spec);
  expect(after.panels).toEqual(before.panels);
  expect(after.motions).toEqual(before.motions);
  expect(after.solids!.find(part=>part.id==='other-footing/solid')).toEqual(before.solids!.find(part=>part.id==='other-footing/solid'));
  expect(after.solids!.filter(part=>part.name.startsWith('Дуговой кожух'))).toHaveLength(4);
  expect(after.solids!.filter(part=>part.name.startsWith('Ось колёс'))).toHaveLength(4);
  expect(after.solids!.filter(part=>part.materialId==='component-caster-tread').every(part=>part.min[1]===0)).toBe(true);
  expect(result.caseworkSource?.layout.sources).toEqual([{image:1,role:'appearance'},{image:2,role:'appearance'},{image:3,role:'detail'}]);
  expect(result.caseworkSource?.casterRevision?.measured.profile.diameterMm).toBe(53);
  verifyGlbParts(makeGlb(after),after);
  if(hasB3dExporter)verifyB3dParts(exportB3dBytesForTest(after),after);
});

it('не публикует частичную правку при отдельном изменении полки или запросе только одной опоры',async()=>{
  const request=input();
  for(const example of ['Вот крупный план колёс, сделай опоры как здесь и убери полку.',
    'По фото замени только левое колесо.']){
    const result=await designWebFurniture({...request,text:example});
    expect(result.kind).toBe('clarify');
    expect(readCasterCloseup).not.toHaveBeenCalled();
  }
});

it('запрашивает именно новый источник детали при сохранённых исходниках',async()=>{
  const request=input();
  const result=await designWebFurniture({...request,images:request.images.slice(0,2)});
  expect(result).toMatchObject({kind:'clarify',text:expect.stringContaining('крупный план одной роликовой опоры')});
  expect(readCasterCloseup).not.toHaveBeenCalled();
});

it('ставит квадратную площадку с четырьмя заводскими отверстиями по подписанным размерам',async()=>{
  const request=input();
  const profile={diameterMm:51,axleSpanMm:46,treadWidthMm:33,trailMm:13,plateWidthMm:34,hoodOuterRadiusMm:29,
    coverInsetMm:3,cap:{radiusMm:21,projectionMm:1.6}};
  vi.mocked(readCasterCloseup).mockResolvedValue({profile,views:1});
  const result=await designWebFurniture({...request,text:text+
    ' Карточка опоры: площадка 40×40 мм, шаг отверстий 29 мм, диаметр отверстий 4,5 мм.'});
  expect(result.kind).toBe('propose');
  if(result.kind!=='propose')return;
  expect(result.caseworkSource?.casterRevision?.measured.profile).toMatchObject({plateWidthMm:40,plateHoles:{pitchMm:29,diameterMm:4.5}});
  const scene=compileScene(result.spec);
  expect(scene.panels).toEqual(request.previousScene!.panels);
  const plates=scene.solids!.filter(part=>part.name==='Монтажная пластина роликовой опоры');
  expect(plates).toHaveLength(4);
  for(const part of plates){
    expect(part.geometry.kind).toBe('extrusion');
    if(part.geometry.kind==='extrusion')expect(part.geometry.contours.slice(1)).toHaveLength(4);
  }
  verifyGlbParts(makeGlb(scene),scene);
  if(hasB3dExporter)verifyB3dParts(exportB3dBytesForTest(scene),scene);
});

it('берёт полноразмерный дубль и сохраняет в группе подпись каждого исходника',async()=>{
  const picture=(opened:boolean)=>sharp(Buffer.from(`<svg width="400" height="320">
    <rect width="400" height="320" fill="#bbb"/><rect x="106" y="28" width="168" height="239" fill="#eee"/>
    <rect x="110" y="${opened?78:114}" width="140" height="72" fill="#182222"/>
    <circle cx="125" cy="270" r="17" fill="#202020"/><circle cx="249" cy="270" r="17" fill="#181818"/>
  </svg>`)).jpeg({quality:91}).toBuffer();
  const full=await picture(false), different=await picture(true);
  const preview=await sharp(full).resize(200,160).jpeg({quality:86}).toBuffer();
  const payload=[preview,full,different,full].map((buffer,index)=>({mimeType:'image/jpeg',data:buffer.toString('base64'),
    source:index===0?'project' as const:'current' as const}));
  const groups=await groupCasterPhotos(payload,new Set([1]),new Set([2,3,4]));
  expect(groups.map(group=>({preferred:group.preferred.index,inputs:group.members.map(source=>source.index)}))).toEqual([
    {preferred:2,inputs:[1,2,4]},{preferred:3,inputs:[3]},
  ]);
});

it('проверяет все четыре крупные фотографии, выбирает более подтверждённую и сообщает о конфликте геометрии',async()=>{
  const request=input(),current=request.images[2];
  request.images=[...request.images.slice(0,2),...[1,2,3,4].map(n=>({...current,data:Buffer.from('macro-'+n).toString('base64')}))];
  const profile={diameterMm:53,axleSpanMm:45,treadWidthMm:32,trailMm:14,plateWidthMm:38,hoodOuterRadiusMm:31,
    coverInsetMm:3.4,cap:{radiusMm:22,projectionMm:1.6}};
  const run=vi.mocked(readCasterCloseup);
  run.mockImplementation(async bytes=>({profile:{...profile,diameterMm:bytes.toString()==='macro-4'?55:53},views:bytes.toString()==='macro-4'?3:1}));
  const result=await designWebFurniture(request);
  expect(run).toHaveBeenCalledTimes(4);
  expect(result.kind).toBe('propose');
  if(result.kind==='propose')expect(result.caseworkSource?.casterRevision?.measured.profile.diameterMm).toBe(55);
  run.mockImplementation(async bytes=>({profile:{...profile,diameterMm:bytes.toString()==='macro-4'?69:53},views:1}));
  const conflict=await designWebFurniture(request);
  expect(conflict).toMatchObject({kind:'clarify',text:expect.stringContaining('разные конструкции роликов')});
});

it('проверяет один новый установочный вид после сохранённого макро и запрашивает именно недостающую привязку',async()=>{
  const first=input();
  const profile={diameterMm:53,axleSpanMm:45,treadWidthMm:32,trailMm:14,plateWidthMm:38,hoodOuterRadiusMm:31,
    coverInsetMm:3.4,cap:{radiusMm:22,projectionMm:1.6}};
  vi.mocked(readCasterCloseup).mockResolvedValue({profile,views:2});
  const saved=await designWebFurniture(first);
  expect(saved.kind).toBe('propose');
  if(saved.kind!=='propose')return;
  vi.mocked(readCasterCloseup).mockClear();
  const next=await sharp({create:{width:640,height:420,channels:3,background:'#bbb'}}).jpeg().toBuffer();
  const newImage={mimeType:'image/jpeg' as const,source:'current' as const,data:next.toString('base64')};
  const reply='Вот ещё один ракурс тумбы. Уточни положение роликов по всем фото. Корпус сохрани.';
  const provider=vi.fn(async(_url:unknown,options:RequestInit)=>{
    const call=JSON.parse(String(options.body));
    expect(call.messages[0].content).toContain('furniture_locate_mounted_casters');
    expect(call.messages[1].content.filter((part:{type:string})=>part.type==='image_url')).toHaveLength(1);
    return Response.json({model:'glm-5.3-flash',choices:[{finish_reason:'stop',message:{role:'assistant',
      content:JSON.stringify({kind:'unresolved',reason:'casters-cropped'})}}]});
  });
  vi.stubEnv('OPENCODE_GO_API_KEY','offline-fixture');
  vi.stubGlobal('fetch',provider);
  const revision=compileScene(saved.spec);
  const request={...first,text:reply,current:saved.spec,previousScene:revision,caseworkSource:saved.caseworkSource,
    images:[...first.images.map(image=>({...image,source:'project' as const})),newImage]};
  const result=await designWebFurniture(request);
  expect(result).toMatchObject({kind:'clarify',execution:'fast-casework',text:expect.stringContaining('обе передние опоры')});
  expect(result.text).toContain('стык с дном');
  expect(result).not.toHaveProperty('spec');
  expect(provider).toHaveBeenCalledTimes(1);
  expect(readCasterCloseup).not.toHaveBeenCalled();
  const duplicate=await designWebFurniture({...request,
    images:[{...newImage,source:'project'},...request.images.slice(1)]});
  expect(duplicate).toMatchObject({kind:'clarify',execution:'local-parameters'});
  expect(provider).toHaveBeenCalledTimes(1);
  expect(compileScene(saved.spec)).toEqual(revision);
});
