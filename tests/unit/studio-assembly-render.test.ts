import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {encodeTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {partMotion} from '../../packages/web-model/src/glb-artifact.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {renderView} from '../../studio/agent/render.js';
import type {Snapshot,Workspace} from '../../studio/agent/workspace.js';
import {ScreenViews} from '../../studio/agent/screen-views.js';
import type {TrialFile} from '../../studio/agent/archive.js';
import {mountBase,mountFixture} from './studio-mount-import-fixture.js';
import {model,setup} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function withMeshes(){
  const raw=mountBase();
  const b3d=encodeTree(mountFixture(raw).tree);
  const design=importB3dWithNativeMeshes(raw,'эскиз');
  const glb=makeGlb(design.scene,undefined,design.nativeMeshes);
  const snapshot={id:'v2',result:{scene:{panels:design.scene.panels.map(p=>({id:p.sourcePartId,name:p.name}))}},
    artifact:{b3d:raw,glb,scene:design.scene,hashes:{b3d:hash(raw),glb:hash(glb)}}} as Snapshot;
  const prior:TrialFile={callId:'a',sourceSha:hash(raw),revisionId:snapshot.id,
    article:'Пример',maker:'Тест',drawerKeys:['drawer'],meshes:7,runnerAxes:0,b3d,sha256:hash(b3d)};
  return {snapshot,prior};
}

function from(snapshot:Snapshot,priorTrial?:TrialFile,render?:typeof renderView,screens?:ScreenViews){
  const workspace={current:snapshot,measure:()=>({parts:[]}),inspect:()=>({})} as unknown as Workspace;
  const agent=createDesigner({workspace,priorTrial,render,screens,onTrial:()=>{throw Error('Просмотр не меняет сборку.');},
    provider:{model:{...model,input:['text','image']},streamFn:()=>{throw Error('Доступ в сеть не требуется.');}}});
  const tool=agent.state.tools!.find(t=>t.name==='render_view')!;
  return {
    revision:(value:Snapshot)=>Object.assign(workspace,{current:value}),
    read:async(name:'measure'|'read_program')=>{
      const check=agent.state.tools!.find(t=>t.name===name)!;
      const out=await check.execute('check',{} as never);
      const note=out.content[0];
      if(note?.type!=='text')throw Error('Нужны размеры выбранного файла.');
      return JSON.parse(note.text);
    },
    show:async (params:Record<string,unknown>,signal?:AbortSignal)=>{
      const result=await tool.execute('image',params as never,signal);
      const photo=result.content.find(c=>c.type==='image');
      const information=result.content.find(c=>c.type==='text');
      if(photo?.type!=='image'||information?.type!=='text')throw Error('Нужны изображение и данные источника.');
      return {data:Buffer.from(photo.data,'base64'),meta:JSON.parse(information.text)};
    },
  };
}

test('агент видит одну глубину по плитам и отдельный размер с фурнитурой у текущего файла',async()=>{
  const {snapshot,prior}=withMeshes();
  const views=new ScreenViews();
  const {show,read}=from(snapshot,prior,undefined,views);
  const closed=await show({view:'side',open:0});
  const opened=await show({view:'top',open:1});
  const expected=importB3dWithNativeMeshes(prior.b3d,'assembly.b3d').scene;
  const span=(i:number)=>Math.round(1000*(expected.bounds.max[i]-expected.bounds.min[i]))/1000;
  const panels={widthMm:360,depthMm:18,heightMm:100};
  const overall={widthMm:span(0),depthMm:span(2),heightMm:span(1)};
  expect(overall).not.toEqual(panels);
  expect(closed.meta.closedSizeMm).toEqual({panels,overall});
  expect(opened.meta.closedSizeMm).toEqual(closed.meta.closedSizeMm);
  for(const name of ['measure','read_program']){
    const result=await read(name);
    expect(result.shown).toMatchObject({revisionId:snapshot.id,sha256:prior.sha256,source:'assembly',closedSizeMm:{panels,overall}});
  }
  views.attach({role:'user',timestamp:0,content:'Исходный файл'},{
    source:'sketch',revisionId:snapshot.id,turnSeq:1,sha256:snapshot.artifact.hashes.b3d});
  const basic=await read('measure');
  expect(basic.shown).toMatchObject({source:'sketch',sha256:snapshot.artifact.hashes.b3d,
    closedSizeMm:{panels,overall:panels}});
  expect((await show({view:'front'})).meta.closedSizeMm).toEqual(basic.shown.closedSizeMm);
  expect((await show({view:'front',source:'assembly'})).meta.closedSizeMm).toEqual(closed.meta.closedSizeMm);
});

test('повторяет открытие показанного файла и сохраняет монтаж при просмотре эскиза',async()=>{
  const {snapshot,prior}=withMeshes();
  const views=new ScreenViews();
  const {show}=from(snapshot,prior,undefined,views);
  const channel=importB3dWithNativeMeshes(prior.b3d,'assembly.b3d').scene.motions![1].id;
  const screen={source:'assembly' as const,revisionId:'v2',jobId:'job',targetJobId:'job',turnSeq:1,sha256:prior.sha256,
    frame:{xray:false,grid:true,dimensions:false,motions:[{id:channel,open:.6}]}};
  views.attach({role:'user',timestamp:0,content:'Сверь'},screen);
  const visible=await show({view:'below'});
  expect(visible.meta.motions.map((m:{open:number})=>m.open)).toEqual([0,.6]);
  const closed=await show({view:'below',open:0});
  expect(visible.data.equals(closed.data)).toBe(false);
  views.attach({role:'user',timestamp:0,content:'Этот эскиз'},{
    ...screen,source:'sketch',jobId:undefined,sha256:snapshot.artifact.hashes.b3d});
  expect((await show({view:'corner'})).meta.source).toBe('sketch');
  expect((await show({view:'corner',source:'assembly'})).meta.source).toBe('assembly');
  views.attach({role:'user',timestamp:0,content:'Другая редакция'},{...screen,revisionId:'earlier'});
  expect((await show({view:'below'})).meta.motions.map((m:{open:number})=>m.open)).toEqual([0,0]);
});

test('по умолчанию агент видит сетки выбранного B3D, отдельно запрашивает эскиз и полный ход',async()=>{
  const {snapshot,prior}=withMeshes();
  const {show}=from(snapshot,prior);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(prior.b3d,'assembly.b3d');
  const glb=makeGlb(scene,undefined,nativeMeshes);
  const full=partMotion(scene,new Map(scene.motions!.map(m=>[m.id,1])));
  const a=await show({view:'below',open:1});
  expect(a.meta).toMatchObject({revisionId:snapshot.id,source:'assembly',state:'saved',sha256:prior.sha256,
    meshes:7,parts:10,motions:[{open:1},{open:1}]});
  expect(JSON.stringify(a.meta)).not.toMatch(/program|glb|[A-Za-z0-9+/]{120}/);
  const expected=await renderView(glb,'below',undefined,{nativeX:true,motion:full});
  expect(a.data.equals(expected)).toBe(true);
  const closed=await show({view:'below',source:'assembly',sha256:prior.sha256});
  expect(closed.data.equals(a.data)).toBe(false);
  const sketch=await show({view:'front',source:'sketch'});
  expect(sketch.meta).toMatchObject({source:'sketch',parts:3,sha256:snapshot.artifact.hashes.b3d});
  expect(sketch.data.equals(await renderView(snapshot.artifact.glb,'front'))).toBe(true);
  const door=a.meta.motions.find((m:{kind:string})=>m.kind==='door');
  const partial=await show({view:'below',motions:[{id:door.id,open:0.5}]});
  expect(partial.meta.motions.map((m:{open:number})=>m.open)).toEqual([.5,0]);
  expect(partial.data.equals(closed.data)).toBe(false);
});

test('нельзя выдать эскиз за сборку, показать другой файл, повторить чужое движение или использовать устаревшие сетки',async()=>{
  const {snapshot,prior}=withMeshes();
  const render=vi.fn<typeof renderView>(async()=>Buffer.from('png'));
  const api=from(snapshot,prior,render);
  await api.show({view:'front'});
  await expect(api.show({view:'front',sha256:snapshot.artifact.hashes.b3d})).rejects.toThrow();
  for(const params of [{open:1.1},{open:-.01},{motions:[{id:'неизвестно',open:1}]}]){
    await expect(api.show({view:'front',...params})).rejects.toThrow();
  }
  await expect(api.show({view:'front'},AbortSignal.abort())).rejects.toThrow();
  prior.b3d[0]^=1;
  await expect(api.show({view:'front'})).rejects.toThrow();
  expect(render).toHaveBeenCalledTimes(1);
  api.revision({...snapshot,id:'другая'});
  await expect(api.show({view:'front',source:'assembly'})).rejects.toThrow();
  expect((await api.show({view:'front'})).meta).toMatchObject({source:'sketch',revisionId:'другая'});
});

test('показывает в сводке невизуализированный крепёж и не выдаёт ошибки импорта за пустую сборку',async()=>{
  const {prior,snapshot}=await setup();
  const {show}=from(snapshot,prior);
  const {meta}=await show({view:'corner'});
  const {scene}=importB3dWithNativeMeshes(prior.b3d,'assembly.b3d');
  expect(meta.unresolvedFasteners).toBeGreaterThan(0);
  expect(meta.unresolvedFasteners).toEqual(scene.unresolvedB3dFasteners);
  const bad=Buffer.from('Проба повреждения');
  await expect(from(snapshot,{...prior,b3d:bad,sha256:hash(bad)}).show({view:'side'})).rejects.toThrow();
});
