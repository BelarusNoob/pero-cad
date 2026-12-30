import {expect,it} from 'vitest';
import type {ToolResultMessage} from '@earendil-works/pi-ai';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {runnerReceipts,visibleTrial,visibleJoints,inheritCalls} from '../../studio/server/runner-receipts.js';
import type {HardwareTrial} from '../../studio/agent/archive.js';

it('связывает восстановленные соединения только с проверенной основой той же редакции',()=>{
  const prior:HardwareTrial={revisionId:'one',sourceSha:'base',callId:'earlier',sha256:'f'.repeat(64),b3d:Buffer.from('old'),
    basis:{revisionId:'one',sourceSha:'base',sha256:'d'.repeat(64),joints:{connections:1,owners:2,axes:4},callId:'j1',
      runner:{callId:'r1',maker:'Фабрика',article:'S1',drawerKeys:['1'],meshes:1,runnerAxes:2}},
    hardware:{items:[],axes:0}};
  const file={...prior,callId:'new',sha256:'b'.repeat(64)};
  function proof(change:Record<string,unknown>={}):ToolResultMessage{
    return {role:'toolResult',toolName:'mount_hardware',isError:false,timestamp:2,toolCallId:'new',
      content:[{type:'text',text:JSON.stringify({restored:true,baseSha256:prior.basis!.sha256,baseCall:'j1',
        created:true,sha256:file.sha256,revisionId:'one',...change})}]};
  }
  const eligible=(record:ToolResultMessage,source=prior)=>inheritCalls([record],file,source,new Set(),new Set(['new']));
  expect(eligible(proof())).toEqual({joint:'j1',runner:'r1'});
  const onlyRunner:HardwareTrial={...file,basis:{maker:'Фабрика',article:'S1',drawerKeys:['1'],meshes:1,runnerAxes:2,
    callId:'r1',sha256:'c'.repeat(64),revisionId:'one',sourceSha:'base'}};
  const noJoints=proof({baseCall:'r1',baseSha256:onlyRunner.basis!.sha256});
  expect(inheritCalls([noJoints],onlyRunner,prior,new Set(),new Set(['new']))).toEqual({runner:'r1'});
  for(const change of [{restored:false},{baseSha256:'oops'},{baseCall:'wrong'},{sha256:'oops'}])
    expect(eligible(proof(change))).toEqual({});
  expect(eligible(proof(),{...prior,revisionId:'another'})).toEqual({});
  expect(eligible(proof(),{...prior,sourceSha:'another'})).toEqual({});
  expect(inheritCalls([proof()],file,prior,new Set(),new Set())).toEqual({});
});


it('выдаёт стяжки только по ответу с совпадающей контрольной суммой файла того же хода и той же редакции',()=>{
  const base=snapshot();
  const sha256='d'.repeat(64),callId='joint';
  const trial={callId,sourceSha:'base',revisionId:base.id,sha256,b3d:Buffer.from('b3d'),joints:{connections:3,owners:12,axes:30}};
  const entry:ToolResultMessage={role:'toolResult',toolName:'join_panels',toolCallId:callId,isError:false,timestamp:1,
    content:[{type:'text',text:JSON.stringify({created:true,releaseAllowed:false,revisionId:base.id,
      ...trial.joints,runnerAxes:0,runnerCallId:null,sha256})}]};
  const match=(history:ToolResultMessage[],file=trial)=>visibleJoints(history,new Set(),new Set(['joint']),base,file,[]);
  expect(match([entry])).toEqual({...trial.joints,sha256});
  expect(match([entry,entry])).toBeUndefined();
  expect(match([{...entry,toolName:'assess_runner'}])).toBeUndefined();
  expect(match([{...entry,isError:true}])).toBeUndefined();
  expect(match([entry],{...trial,sha256:'f'.repeat(64)})).toBeUndefined();
  expect(match([entry],{...trial,revisionId:'stale'})).toBeUndefined();
  expect(visibleJoints([entry],new Set(['joint']),new Set(),base,trial,[])).toBeUndefined();
});

import {createHash} from 'node:crypto';

it('отдаёт примерку только с замерами тех же ящиков, артикула и успешной операции',()=>{
  const base=snapshot();
  const a=check();
  a.report.status='candidate';
  const recorded=result('check-a',a);
  const bytes=Buffer.from('проверяемый файл');
  const trial={article:a.report.article,maker:a.report.maker,revisionId:base.id,sourceSha:'base',
    b3d:bytes,sha256:createHash('sha256').update(bytes).digest('hex'),
    drawerKeys:['["a","b"]'],meshes:18,runnerAxes:6,callId:'check-a'};
  expect(visibleTrial([recorded],calls,base,trial)).toBeUndefined();
  const response=JSON.parse((recorded.content[0] as {text:string}).text);
  const mark=(created:boolean,meshes:number)=>{recorded.content=[{type:'text',text:JSON.stringify({...response,
    trial:{created,drawers:1,meshes,runnerAxes:6}})}];};
  mark(false,18);
  expect(visibleTrial([recorded],calls,base,trial)).toBeUndefined();
  mark(true,24);
  expect(visibleTrial([recorded],calls,base,trial)).toBeUndefined();
  mark(true,18);
  const valid=visibleTrial([recorded],calls,base,trial);
  expect(valid).toEqual({article:a.report.article,maker:a.report.maker,drawerKeys:trial.drawerKeys,
    meshes:18,runnerAxes:6,sha256:trial.sha256});
  for(const change of [{callId:'check-b'},{maker:'Другая'},{article:'R/900'},{drawerKeys:['["a","z"]']},
    {drawerKeys:[...trial.drawerKeys,'unknown']},{revisionId:'stale'}])
    expect(visibleTrial([recorded],calls,base,{...trial,...change})).toBeUndefined();
  expect(visibleTrial([recorded],new Set(),base,trial)).toBeUndefined();
  expect(visibleTrial([recorded,recorded],calls,base,trial)).toBeUndefined();
  expect(visibleTrial([result('check-a',check())],calls,base,trial)).toBeUndefined();
  expect(visibleTrial([recorded,result('check-b',check())],calls,base,trial)).toBeUndefined();
});

const selection={leftSide:'a',rightSide:'b',bottom:'c',facade:'d',leftSupport:'u',rightSupport:'v'};
const calls=new Set(['check-a','check-b']);
function snapshot(){
  const panel=(id:string,name:string,min:number[],max:number[],thickness:number)=>
    ({id,name,bounds:{min,max},thickness});
  const parts=[
    panel('a','Боковина слева',[30,60,30],[42,210,380],12),
    panel('b','Боковина справа',[514,60,30],[526,210,380],12),
    panel('c','Дно',[30,52,30],[526,60,380],8),
    panel('d','Верхний фасад',[0,40,9],[560,231,29],20),
    panel('u','Левая стенка корпуса',[0,0,30],[20,250,450],20),
    panel('v','Правая стенка корпуса',[536,0,30],[556,250,450],20),
  ];
  return {id:'version',program:{source:'private-code'},result:{scene:{panels:parts}},artifact:{readback:{
    parts,slides:[{id:'movement',delta:[0,0,-300],movingIds:['a','b','c','d']}],rotations:[],
  }}} as unknown as Snapshot;
}

function check(){
  return {index:0,parts:{...selection},report:{
    revisionId:'version',maker:'Фабрика',article:'S/360',nominalMm:360,status:'change',
    actual:{freeDepthMm:420,boxWidthMm:496,leftDepthMm:350,rightDepthMm:350,
      bottomWidthMm:496,bottomDepthMm:350,bottomMm:8,bottomBottomYMm:52,leftWallBottomYMm:60,rightWallBottomYMm:60,
      leftGapMm:10,rightGapMm:10,travelMm:300,facadeOffsetMm:1,rightFacadeOffsetMm:1},
    required:{minDepthMm:370,boxWidthMm:500,leftDepthMm:350,rightDepthMm:350,
      bottomWidthMm:476,bottomDepthMm:338,bottomMm:10,bottomBottomYMm:70,leftWallBottomYMm:62,rightWallBottomYMm:62,
      leftGapMm:8,rightGapMm:8,travelMm:320,facadeOffsetMm:3,rightFacadeOffsetMm:3,riseMm:8},
    notes:['private-note'],releaseAllowed:false,drillingVerified:false,
  }};
}
function result(id:string,...checks:unknown[]):ToolResultMessage{
  const text=JSON.stringify({checks,installed:false,releaseAllowed:false,internal:'private-field'});
  return {role:'toolResult',toolName:'assess_runner',toolCallId:id,isError:false,timestamp:1,content:[{type:'text',text}]};
}

it('показывает для каждого артикула свою глубину дна, включая отрицательный подъём накладного дна',()=>{
  const first=check(),second=check();
  second.report.article='S/460';
  second.report.nominalMm=460;
  second.report.required.leftDepthMm=second.report.required.rightDepthMm=450;
  second.report.required.bottomDepthMm=438;
  second.report.required.minDepthMm=470;
  second.report.status='blocked';
  const receipts=runnerReceipts([result('check-a',first),result('check-b',second)],calls,snapshot());
  expect(receipts).toHaveLength(2);
  expect(receipts[0]).toMatchObject({title:'Верхний фасад',maker:'Фабрика',article:'S/360',status:'change',
    minDepthMm:370,freeDepthMm:420});
  expect(receipts[0].rows).toContainEqual({label:'Подъём дна',actualMm:-8,requiredMm:8});
  expect(receipts[0].rows).toContainEqual({label:'Глубина дна',actualMm:350,requiredMm:338});
  expect(receipts[1].rows).toContainEqual({label:'Глубина дна',actualMm:350,requiredMm:438});
  expect(receipts[1]).toMatchObject({article:'S/460',status:'blocked',minDepthMm:470});
  expect(JSON.stringify(receipts)).not.toContain('private');
  expect(receipts[0].drawerKey).toBe(receipts[1].drawerKey);
});

it('оставляет последнюю успешную сверку артикула и ящика в этом ходе, не склеивая производителей',()=>{
  const changed=check(),other=check();
  changed.report.status='blocked';
  other.report.maker='Вторая фабрика';
  const history=[
    result('one',check()),result('two',other),result('three',changed),
    {...result('error',check()),isError:true},result('outside',check()),
  ];
  const entries=runnerReceipts(history,new Set(['error','three','two','one']),snapshot());
  expect(entries.map(r=>[r.maker,r.drawerKey,r.status])).toEqual([
    ['Фабрика','["a","b"]','blocked'],['Вторая фабрика','["a","b"]','change'],
  ]);
});

it('различает два ящика с одинаковыми названиями фасадов при перестановке порядка проверки',()=>{
  const s=snapshot();
  const second=check();
  second.parts={...second.parts,leftSide:'a2',rightSide:'b2',bottom:'c2',facade:'d2'};
  second.index=1;
  for(const p of s.artifact.readback.parts.slice(0,4))s.artifact.readback.parts.push({...p,id:p.id+'2'});
  s.artifact.readback.slides.push({...s.artifact.readback.slides[0],id:'other',movingIds:['a2','b2','c2','d2']});
  const first=check();
  const again={...second,index:0,report:{...second.report,status:'incomplete'}};
  const entries=runnerReceipts([result('check-a',first,second),result('check-b',again)],calls,s);
  expect(entries.map(r=>[r.title,r.drawerKey,r.status])).toEqual([
    ['Верхний фасад','["a","b"]','change'],['Верхний фасад','["a2","b2"]','incomplete'],
  ]);
});

it('принимает только однозначную успешную сверку указанного хода, не использует ответы из другой редакции',()=>{
  const valid=result('check-a',check());
  const old=check();old.report.revisionId='wrong';
  expect(runnerReceipts([
    {role:'user',timestamp:0,content:JSON.stringify(valid)},
    result('other-job',check()),result('check-a',old),result('check-b',check()),
    {...valid,toolName:'other-tool'},
  ],calls,snapshot()).map(r=>r.article)).toEqual(['S/360']);
  for(const item of [{...valid,isError:true},{...valid,toolName:'runner_catalog'},result('check-a',old)])
    expect(runnerReceipts([item],calls,snapshot())).toEqual([]);
  expect(runnerReceipts([valid,valid],calls,snapshot())).toEqual([]);
});

it('не связывает результат с отсутствующими, повторными или чужими деталями',()=>{
  const original=check();
  const receipts=(item:typeof original,s=snapshot())=>runnerReceipts([result('check-a',item)],calls,s);
  expect(receipts({...original,parts:{...selection,bottom:'not-found'}})).toEqual([]);
  expect(receipts({...original,parts:{...selection,facade:'a'}})).toEqual([]);
  const s=snapshot();
  s.artifact.readback.slides[0].movingIds=['a','b','c'];
  expect(receipts(original,s)).toEqual([]);
  const duplicate=snapshot();
  duplicate.artifact.readback.parts.push(duplicate.artifact.readback.parts[0]);
  expect(receipts(original,duplicate)).toEqual([]);
});

it('пропускает повреждённый архив и отбрасывает числа с посторонними типами',()=>{
  const item=check();
  const invalid={...item,report:{...item.report,actual:{...item.report.actual,bottomDepthMm:'private'}}};
  expect(runnerReceipts([result('check-a',invalid)],calls,snapshot())).toEqual([]);
  const first=result('check-a',item),second=result('check-b',item);
  first.content=[{type:'text',text:'not JSON'}];
  expect(runnerReceipts([first,second],calls,snapshot())).toHaveLength(1);
  first.content=[...second.content,...second.content];
  expect(runnerReceipts([first],calls,snapshot())).toEqual([]);
});
