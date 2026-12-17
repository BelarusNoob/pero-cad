import {it,expect,vi} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {applySceneEdits} from '../src/scene-edits.js';
import {designProduct} from '../src/product-design.js';
import {compileScene} from '../src/scene.js';
import {line} from '../src/contours.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';
import {verifyB3dParts} from '../src/verify-b3d.js';
import type {callModel} from '../src/go.js';
const spec=webSpecSchema.parse({name:'Два узла',version:1,panels:[
  {id:'web',name:'Царга',plane:'xy',thickness:18,uSize:640,vSize:220,band:true,materialId:'board-oak'}],
  profiles:[{id:'support',name:'Профиль',from:[-40,0,320],to:[-40,720,320],width:25,depth:20,
    fromCut:'y',toCut:'y',materialId:'metal-aluminum-graphite'}]});
const points:[number,number][]=[[0,0],[420,0],[640,52],[640,220],[0,220]];
const contours=[points.map((p,i)=>line(p,points[(i+1)%points.length]))];
const change={action:'replaceContours',target:{kind:'part',id:'web/panel'},params:{contours}};
const transfer=[{from:[0,0],to:[[0,0],[0,1]]},{from:[0,1],to:[[0,2]]}];
it.skipIf(!hasB3dExporter)('переносит ленту на явно указанные участки и сохраняет остальные кромки',()=>{
  const edited=applySceneEdits(compileScene(spec),[{action:'replaceContours',target:{kind:'part',id:'web/panel'},contours,
    edgeMap:[{from:[0,0],to:[[0,0],[0,1]]},{from:[0,1],to:[[0,2]]}]}]);
  expect(edited.panels[0].edges.map(e=>e.segmentIndex)).toEqual([0,1,2,3,4]);
  expect(edited.panels[0].edges.every(e=>e.materialId==='edge-oak'&&e.thickness===1)).toBe(true);
  verifyB3dParts(exportB3dBytesForTest(edited),edited);
});
it('не разрешает потерю, наложение кромок или ссылку на отсутствующий участок',()=>{
  const scene=compileScene(spec);
  for(const pairs of [[],[...transfer,transfer[0]],[{from:[0,0],to:[[0,3]]},transfer[1]],
    [{from:[0,0],to:[[0,12]]},transfer[1]],[...transfer,{from:[0,14],to:[[0,2]]}]]){
    const patch=[{action:'replaceContours',target:{kind:'part',id:'web/panel'},contours,edgeMap:pairs}];
    expect(()=>applySceneEdits(scene,patch as Parameters<typeof applySceneEdits>[1])).toThrow();
    expect(scene.panels[0].edges).toHaveLength(4);
  }
});
it('изолирует независимую автоправку в черновике, но не дробит ручную транзакцию',async()=>{
  const operations=[change,{action:'setParameters',target:{kind:'profile',id:'support'},params:{from:[-40,0,520]}}];
  const ask=vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',content:JSON.stringify({kind:'edit',message:'Исправлено',operations})});
  const input={instruction:'Сверь с эскизом',previous:{spec,turns:[]},signal:new AbortController().signal,references:[]};
  const result=await designProduct({...input,differences:['Наклон и контур']},ask);
  if(result.kind!=='designed')throw Error('Не сохранён независимый фрагмент');
  expect(result.product.spec!.profiles![0].from[2]).toBe(520);
  expect(result.scene.panels[0]).toEqual(compileScene(spec).panels[0]);
  expect(result.pendingRepair?.message).toContain('кромк');
  expect(result.product.checks?.modelStatus).toBe('review');
  expect(result.product.turns.at(-1)?.reply).not.toBe('Исправлено');
  await expect(designProduct(input,ask)).rejects.toMatchObject({code:'MODEL_INVALID'});
  expect(spec.profiles![0].from[2]).toBe(320);
});

it('не разрешает автокоррекции предварительно выбросить ленту ради нового контура',async()=>{
  const source={instruction:'Сверь с эскизом',previous:{spec,turns:[]},signal:new AbortController().signal,references:[],
    differences:['Новый срез']};
  const strip=(i:number)=>({action:'setEdge',target:{kind:'part',id:'web/panel'},
    params:{selector:{kind:'segment',contourIndex:0,segmentIndex:i},edge:null}});
  for(const initial of [[{action:'setParameters',target:{kind:'panel',id:'web'},params:{band:false}}],
    [strip(0),strip(1)]]){
    const ask=vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',
      content:JSON.stringify({kind:'edit',message:'Готово',operations:[...initial,change]})});
    await expect(designProduct(source,ask)).rejects.toThrow(/кромк/iu);
  }
  const operations=[strip(0),{...change,params:{contours,edgeMap:[{from:[0,1],to:[[0,1],[0,2]]}]}}];
  const masked=vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',
    content:JSON.stringify({kind:'edit',message:'Готово',operations})});
  await expect(designProduct(source,masked)).rejects.toThrow(/кромк/iu);
});
