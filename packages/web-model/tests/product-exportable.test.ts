import {it,expect,vi} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {designProduct} from '../src/product-design.js';
import type {callModel} from '../src/go.js';
import {makeGlb} from '../src/glb.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';
import {CadPlannerProposals} from '../../../apps/api/src/web/cad-planner-proposals.js';
const cylinder=(arcDegrees:number)=>({name:'Дуга',version:1,panels:[
  {id:'arc',name:'Оболочка',plane:'xy',thickness:18,uSize:260,vSize:290,materialId:'board-oak',
   bend:{outerRadius:176,startDegrees:15,arcDegrees}}]});
it('не даёт предложить сплошную окружность как одну разворачиваемую панель',()=>{
  expect(()=>compileScene(webSpecSchema.parse(cylinder(360)))).toThrow(/360|развёрт|стык/iu);
  expect(compileScene(webSpecSchema.parse(cylinder(238))).panels[0].bend?.arcDegrees).toBe(238);
});
it('возвращает несовместимый гиб модели на исправление до выдачи редакции',async()=>{
  const receive=vi.fn<typeof callModel>().mockImplementation(async()=>({role:'assistant',
    content:JSON.stringify({kind:'design',message:'Фасад',spec:cylinder(receive.mock.calls.length===1?360:155)})}));
  const r=await designProduct({previous:{turns:[]},signal:new AbortController().signal,references:[],
    instruction:'Гнутый фасад с открытым стыком.'},receive);
  if(r.kind!=='designed')throw Error('Нет изделия');
  expect(r.scene.panels[0].bend?.arcDegrees).toBe(155);
  expect(receive.mock.calls.length).toBe(2);
  expect(JSON.stringify(receive.mock.calls[1][0].messages)).toMatch(/360/);
});

it.skipIf(!hasB3dExporter)('до публикации проверяет настоящий B3D и не заменяет исходный снимок',async()=>{
  const scene=compileScene(webSpecSchema.parse(cylinder(170)));
  const p={scene,glb:makeGlb(scene),snapshot:{product:{turns:[]}}};
  const proposals=new CadPlannerProposals();
  const valid=await proposals.prepareProduct(p,async model=>exportB3dBytesForTest(model),new AbortController().signal);
  expect(valid.nativeB3d?.subarray(0,4).toString()).toBe('BZ85');
  expect(p).not.toHaveProperty('nativeB3d');
  await expect(proposals.prepareProduct(p,async()=>Buffer.from('bad'),new AbortController().signal)).rejects.toThrow(/B3D/u);
  const aborted=AbortSignal.abort();
  await expect(proposals.prepareProduct(p,async()=>Buffer.alloc(1),aborted)).rejects.toMatchObject({name:'AbortError'});
});
