import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {ScreenViews} from '../../studio/agent/screen-views.js';
import {Workspace} from '../../studio/agent/workspace.js';
import {setup,model,exporter,runner} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
test('при пересчёте сверяет вид, размеры и присадку с показанной полной сборкой',async()=>{
  const {library,snapshot,prior,history}=await setup();
  const screens=new ScreenViews();
  const workspace=new Workspace(async()=>{throw Error('Не нужен расчёт геометрии');},exporter,snapshot);
  const frames:string[]=[];
  const files:string[]=[];
  const agent=createDesigner({workspace,library,history,priorTrial:prior,screens,
    onPlacement:file=>frames.push(file.sha256),
    onTrial:file=>{if(file)files.push(file.sha256);},render:async()=>Buffer.from('test'),
    provider:{model:{...model,input:['text','image']},streamFn:()=>{throw Error('Доступ к модели не требуется');}}});
  let id=0;
  async function run(name:string,params:Record<string,unknown>={}){
    const tool=agent.state.tools!.find(t=>t.name===name)!;
    const r=await tool.execute('c'+(++id),params as never);
    const text=r.content.find(p=>p.type==='text');
    if(text?.type!=='text')throw Error('Нет отчёта');
    return JSON.parse(text.text);
  }
  async function visible(sha:string,holes:number){
    expect((await run('render_view',{view:'front'})).sha256).toBe(sha);
    const program=await run('read_program');
    expect(program.shown.sha256).toBe(sha);
    expect(program.assembly.check?.sha256).toBe(sha);
    expect(program.assembly.check?.drilling.matched).toBe(holes);
    expect((await run('measure')).shown.sha256).toBe(sha);
    expect(await run('inspect_panels')).toMatchObject({sha256:sha,catalogHoles:holes});
    const panel=await run('inspect_panels',{sourceId:'face'});
    expect(panel.rows[0].catalogHoles).toBe(holes-4);
    const fasteners=await run('inspect_panels',{view:'through',sourceId:'face',sha256:sha});
    expect(fasteners.rows).toHaveLength(holes-4);
    expect(fasteners.rows.every((row:{owner:string})=>row.owner.includes('Кнопка'))).toBe(true);
  }
  await visible(prior.sha256,6);
  const rails=await run('assess_runner',runner);
  expect(rails.trial.pending).toBeTruthy();
  await visible(prior.sha256,6);
  const partial=await run('join_panels',{mode:'update',placements:[]});
  expect(partial.pending).toBeTruthy();
  expect(partial.sha256).not.toBe(prior.sha256);
  expect(partial.panelSummary).toMatchObject({state:'pending',sha256:partial.sha256,catalogHoles:4});
  expect(await run('inspect_panels',{source:'calculation',sha256:partial.sha256}))
    .toMatchObject({state:'pending',catalogHoles:4});
  const staged=await run('inspect_panels',{source:'calculation',view:'through',sourceId:'face',sha256:partial.sha256});
  expect(staged.rows).toHaveLength(0);
  await expect(run('inspect_panels',{sha256:partial.sha256})).rejects.toThrow();
  expect(await run('render_view',{view:'side',source:'calculation'}))
    .toMatchObject({sha256:partial.sha256,state:'pending'});
  await visible(prior.sha256,6);
  expect(frames).toEqual([]);
  expect(files).toEqual([]);
  const done=await run('mount_hardware',{placements:[],remove:['B']});
  expect(done.sha256).not.toBe(prior.sha256);
  expect(files).toEqual([done.sha256]);
  expect(frames).toEqual([done.sha256]);
  await visible(done.sha256,5);
});
