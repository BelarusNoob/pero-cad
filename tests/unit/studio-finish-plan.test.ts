import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {Workspace,type Snapshot} from '../../studio/agent/workspace.js';
import {effectiveScene,type FinishChange} from '../../studio/agent/finish-plan.js';
import type {createKernel} from '../../studio/kernel/runtime/program.js';
import {parseKernelResult,type KernelScene} from '../../studio/kernel/runtime/result.js';
import type {makeArtifact} from '../../studio/kernel/artifact.js';
import type {Copy} from '../../studio/library/transfer.js';

const source='def build(**params): ...';
const red={name:'Красный матовый',color:'#AB2612'};
const tape={name:'ПВХ белый',color:'#EDEDED'};
const oak={id:'oak-veneer',scaleMm:550,scaleMmY:920,rotationDeg:-90};
const finish:FinishChange={panel:'a',...red,edge:tape,grain:'u'};
const check=async()=>{};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function example():KernelScene{
  const face:KernelScene['panels'][number]={
    id:'a',moduleId:'box',name:'Фасад',materialId:'base',plane:'xy',min:[0,0,0],max:[400,240,18],
    contours:[[{type:'line',start:[0,0],end:[400,0]},{type:'line',start:[400,0],end:[400,240]},
      {type:'line',start:[400,240],end:[0,240]},{type:'line',start:[0,240],end:[0,0]}]],
    holes:[{name:'Чашка',face:'max',center:[45,45],diameter:15,depth:12}],grain:'v',
    edges:[{materialId:'band',contourIndex:0,segmentIndex:1,thickness:.8,width:22},
      {materialId:'band',contourIndex:0,segmentIndex:3,thickness:2,width:23}],
  };
  return {name:'Тест',units:'mm',modules:[{id:'box',name:'Модуль'}],
    materials:[{id:'base',name:'Плита',color:'#123456'},{id:'band',name:'Лента',color:'#AAAAAA'},
      {id:'spare',name:'Запасной',color:'#888888'}],
    // Общие ссылки на кромки двух панелей не дают права менять соседнюю панель.
    panels:[face,{...face,id:'b',min:[0,300,0],max:[400,540,18]},
      {...face,id:'__proto__',min:[0,600,0],max:[400,840,18],edges:[]}]};
}
function setup(scene=example()){
  const kernel=vi.fn<ReturnType<typeof createKernel>>(async()=>({
    scene:structuredClone(scene),status:'calculated',info:{partCount:scene.panels.length},
    proof:{protocol:1,runtime:'vm',image:'demo',inputHash:'program',sceneHash:hash(scene),elapsedMs:1},
  }));
  const exporter=vi.fn<typeof makeArtifact>(async input=>{
    const checked=parseKernelResult(Buffer.from(JSON.stringify({ok:true,scene:input}))).scene;
    return {
      b3d:Buffer.from('BZ85'+hash(checked)),glb:Buffer.from('glTF'),issues:[],
      hashes:{b3d:hash(checked),glb:'mesh',scene:'preview'},
      scene:{units:'mm',name:checked.name,modules:checked.modules,panels:[],materials:[],
        bounds:{min:[0,0,0],max:[400,840,18]}},
      readback:{profile:'10.13',verified:true,complete:true,limitations:[],slides:[],rotations:[],
        parts:checked.panels.map(p=>({id:p.id,type:4002,bounds:{min:p.min,max:p.max},thickness:18,
          cuts:[],edges:[],segments:[],bend:null,turned:null,development:null,
          worldMatrixColumnMajor:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]}))},
    };
  });
  const workspace=new Workspace(kernel,'/trusted/exporter',undefined,exporter);
  return {scene,kernel,workspace,exporter};
}

function material(scene:KernelScene,id:string){
  const panel=scene.panels.find(p=>p.id===id)!;
  return scene.materials.find(m=>m.id===panel.materialId)!;
}

it('меняет выбранные пласти, рисунок и ленты за одну проверку, не пересчитывает и не подменяет исходную программу',async()=>{
  const {workspace,kernel,exporter}=setup();
  const original=await workspace.build({source,params:{height:240}});
  const requests=[structuredClone(finish),{panel:'__proto__',decor:{...oak},grain:'none' as const}];
  const checked=vi.fn(async(before:Snapshot,after:Snapshot)=>{
    expect(before).toEqual(original);
    expect(workspace.current).toEqual(original);
    expect(effectiveScene(after)).toEqual(exporter.mock.calls.at(-1)![0]);
    before.result.scene.panels.length=0;
    after.program.source='changed';
    after.artifact.b3d.fill(0);
    after.result.proof.sceneHash='changed';
    after.finishes=undefined;
  });
  const pending=workspace.refinish(requests,checked);
  requests[0].panel='b';
  const next=await pending;
  expect(kernel).toHaveBeenCalledOnce();
  expect(exporter).toHaveBeenCalledTimes(2);
  expect(checked).toHaveBeenCalledOnce();
  expect(next.parentId).toBe(original.id);
  expect(next.id).not.toBe(original.id);
  expect(next.program).toEqual(original.program);
  expect(next.result).toEqual(original.result);
  expect(next.result.proof.sceneHash).toBe(hash(next.result.scene));
  expect(next.artifact.b3d.toString()).toMatch(/^BZ85/);
  const scene=effectiveScene(next);
  expect(scene.materials.slice(0,3)).toEqual(original.result.scene.materials);
  expect(material(scene,'a')).toMatchObject(red);
  expect(material(scene,'__proto__').decor).toEqual({...oak,rotationDeg:270});
  expect(scene.panels[2].grain).toBeUndefined();
  expect(scene.panels[1]).toEqual(original.result.scene.panels[1]);
  const edgeId=scene.materials.find(m=>m.name===tape.name)!.id;
  expect(scene.panels[0]).toEqual({...original.result.scene.panels[0],grain:'u',materialId:material(scene,'a').id,
    edges:original.result.scene.panels[0].edges.map(e=>({...e,materialId:edgeId}))});
  expect(workspace.measure(['a'])).toMatchObject({materials:scene.materials,parts:[{grain:'u',materialId:material(scene,'a').id}]});
  scene.panels.length=0;
  next.result.scene.materials.length=0;
  expect(workspace.current!.result).toEqual(original.result);
});

it('сохраняет независимые правки по ID после JSON, повтора, смены только grain и сброса к исходной панели',async()=>{
  const {workspace,kernel,exporter}=setup();
  const initial=await workspace.build({source});
  const first=await workspace.refinish([finish,{panel:'b',...red}],check);
  const a=effectiveScene(first);
  expect(material(a,'a').id).toBe(material(a,'b').id);
  expect(a.materials).toHaveLength(initial.result.scene.materials.length+2);
  const again=await workspace.refinish([{panel:'b',...red},finish],check);
  expect(effectiveScene(again)).toEqual(a);
  const restored=new Workspace(kernel,'/trusted/exporter',JSON.parse(JSON.stringify(again)),exporter);
  expect(effectiveScene(restored.current!)).toEqual(a);
  const grain=effectiveScene(await restored.refinish([{panel:'a',grain:'none'}],check));
  expect(grain.panels[0].grain).toBeUndefined();
  expect(grain.materials).toEqual(a.materials);
  expect(grain.panels[0].edges).toEqual(a.panels[0].edges);
  const reset=effectiveScene(await restored.refinish([{panel:'a',reset:true}],check));
  expect(reset.panels[0]).toEqual(initial.result.scene.panels[0]);
  expect(reset.panels[1]).toEqual(a.panels[1]);
  const clear=await restored.refinish([{panel:'b',reset:true}],check);
  expect(clear.finishes).toBeUndefined();
  expect(effectiveScene(clear)).toEqual(initial.result.scene);
  expect(kernel).toHaveBeenCalledOnce();
});

it('не присваивает чужой материал при конфликте вычисленного ID с неиспользуемым материалом программы',async()=>{
  const {workspace,scene}=setup();
  await workspace.build({source});
  const first=effectiveScene(await workspace.refinish([{panel:'a',...red}],check));
  const collision={id:material(first,'a').id,name:'Другая запись',color:'#FFAA00'};
  scene.materials.push(collision);
  const next=effectiveScene(await workspace.build({source}));
  expect(next.materials).toContainEqual(collision);
  expect(material(next,'a')).toMatchObject(red);
  expect(material(next,'a').id).not.toBe(collision.id);
  expect(new Set(next.materials.map(m=>m.id)).size).toBe(next.materials.length);
});

it('при новом расчёте размеров переносит отделку на ту же деталь, а при смене материала или удалении снимает с пояснением',async()=>{
  const {workspace,scene}=setup();
  await workspace.build({source});
  const first=await workspace.refinish([finish,{panel:'__proto__',...red}],check);
  const fixed=material(effectiveScene(first),'a').id;
  scene.panels.reverse();
  scene.panels[2].max[0]=470;
  const resized=await workspace.build({params:{width:470}});
  expect(effectiveScene(resized).panels[2]).toMatchObject({id:'a',grain:'u',materialId:fixed,max:[470,240,18]});
  expect(resized.result.scene).toEqual(scene);
  scene.panels.shift();
  scene.materials[0].color='#718346';
  const replacement=await workspace.build({source:source+' # новая отделка'});
  expect(effectiveScene(replacement)).toEqual(scene);
  expect(replacement.finishes).toBeUndefined();
  expect(replacement.artifact.issues.join(' ')).toContain('__proto__');
  expect(replacement.artifact.issues.join(' ')).toMatch(/«a».*материал/i);
});

it('при изменении в программе отдельных торцов и ориентации оставляет только независимую отделку пласти',async()=>{
  const {workspace,scene}=setup();
  await workspace.build({source});
  await workspace.refinish([finish],check);
  scene.panels[0].edges=[{...scene.panels[0].edges[0],segmentIndex:0}];
  delete scene.panels[0].grain;
  const next=await workspace.build({source});
  const effective=effectiveScene(next);
  expect(material(effective,'a')).toMatchObject(red);
  expect(effective.panels[0].edges).toEqual(scene.panels[0].edges);
  expect(effective.panels[0].grain).toBeUndefined();
  expect(next.artifact.issues.join(' ')).toMatch(/кром/i);
  expect(next.artifact.issues.join(' ')).toMatch(/рисунк/i);
});

it('отклоняет всю ошибочную правку без экспорта и не добавляет несуществующую кромку',async()=>{
  const {workspace,exporter}=setup();
  await expect(workspace.refinish([finish],check)).rejects.toMatchObject({code:'missing'});
  const saved=await workspace.build({source});
  for(const rows of [[],[finish,{panel:'missing',...red}],[finish,finish],[{panel:'a'}],
    [{panel:'a',color:'#FFFFFF'}],[{panel:'a',name:'A'}],[{panel:'a',color:'red',name:'A'}],
    [{panel:'a',...red,decor:oak}],[{panel:'a',decor:{id:'unknown-image'}}],[{panel:'a',grain:'v',reset:true}],
    [{panel:'__proto__',edge:tape}],[{panel:'a',edge:{name:'Лента',color:'#001234'}}]] as FinishChange[][]){
    await expect(workspace.refinish(rows,check)).rejects.toMatchObject({code:'input'});
    expect(workspace.current).toEqual(saved);
  }
  expect(exporter).toHaveBeenCalledOnce();
});

it('держит блокировку до завершения проверки, откатывает сбой, отмену и скрывает внутренние сообщения экспортёра',async()=>{
  const {workspace,kernel,exporter}=setup();
  const saved=await workspace.build({source});
  let release!:()=>void;
  const wait=new Promise<void>(done=>release=done);
  let ready!:()=>void;
  const started=new Promise<void>(done=>ready=done);
  const controller=new AbortController();
  const pending=workspace.refinish([finish],async()=>{ready();await wait;},controller.signal);
  await Promise.race([started,pending]);
  await expect(workspace.refinish([finish],check)).rejects.toMatchObject({code:'conflict'});
  await expect(workspace.build({source})).rejects.toMatchObject({code:'conflict'});
  expect(workspace.current).toEqual(saved);
  controller.abort('stop');release();
  await expect(pending).rejects.toBe('stop');
  await expect(workspace.refinish([finish],async()=>{throw Error('Не сохранился механизм.');})).rejects.toThrow('Не сохранился механизм');
  exporter.mockRejectedValueOnce(Error('private path'));
  await expect(workspace.refinish([finish],check)).rejects.toMatchObject({code:'export',message:expect.not.stringContaining('private')});
  expect(workspace.current).toEqual(saved);
  expect((await workspace.refinish([finish],check)).parentId).toBe(saved.id);
  expect(kernel).toHaveBeenCalledOnce();
});

it('сверяет перенос узла с исходным материалом и отвергает расхождение геометрии до публикации',async()=>{
  const {workspace,exporter}=setup();
  const transfer:Copy={request:{ref:'N:s:0',origin:[0,0,0],material:'base',prefix:'p'},
    targets:[{source:'P:s:1',id:'a',material:'base',plane:'xy',min:[0,0,0],max:[400,240,18],thickness:18}],
    parts:[{id:'a',name:'Фасад',material:'base',origin:[0,0,0],plane:'xy',width:400,height:240,thickness:18}],
    issues:['Проверить крепёж.'],contacts:[],size:[400,240,18]};
  await workspace.build({source,copies:[transfer]});
  const before=await workspace.refinish([finish],check);
  expect(before.copies).toEqual([transfer]);
  expect(before.artifact.issues).toContain('Проверить крепёж.');
  const changed=structuredClone(before.artifact);
  changed.readback.parts[0].bounds.max[0]+=5;
  exporter.mockResolvedValueOnce(changed);
  const verifying=vi.fn(check);
  await expect(workspace.refinish([{panel:'a',grain:'v'}],verifying)).rejects.toThrow(/перенос/i);
  expect(verifying).not.toHaveBeenCalled();
  expect(workspace.current).toEqual(before);
});
