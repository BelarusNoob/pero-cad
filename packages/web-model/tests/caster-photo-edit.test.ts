import {afterEach,expect,it,vi} from 'vitest';
import {readCasterCloseup} from '../src/caster-closeup.js';
import {designWebFurniture} from '../src/design-web-furniture.js';
import {needsCaseworkSource} from '../src/casework-construction-edit.js';
import {addPhotoCasters} from '../src/photo-casters.js';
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

afterEach(()=>{vi.clearAllMocks();vi.unstubAllGlobals();});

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
