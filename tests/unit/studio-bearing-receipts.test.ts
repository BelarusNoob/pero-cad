import {createHash} from 'node:crypto';
import type {AssistantMessage,Message} from '@earendil-works/pi-ai';
import {expect,it} from 'vitest';
import type {HardwareTrial} from '../../studio/agent/archive.js';
import {bearingReport,type BearingReport} from '../../studio/agent/bearing-report.js';
import type {Entry} from '../../studio/agent/journal.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {bearingReceipt} from '../../studio/server/bearing-receipts.js';
import {visibleHardware} from '../../studio/server/runner-receipts.js';

const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const jobId='job',revisionId='revision',callId='mount';
const b3d=Buffer.from('assembly'),sha256=digest(b3d),source=Buffer.from('source'),sourceSha=digest(source);
const panels=['l','r','shelf','door'].map(id=>({id,name:id==='shelf'?'Съёмная деталь':id==='door'?'Дверца':'Боковина'}));
const snapshot={id:revisionId,result:{scene:{panels}},artifact:{b3d:source,hashes:{b3d:sourceSha}}} as unknown as Snapshot;
const rows:BearingReport['rows']=['l','r'].flatMap(host=>[37,210].map(front=>({
  key:'hidden-'+host+front,host,panel:'shelf',side:host==='l'?'left':'right',positionMm:front+20,
  fromEdgesMm:{front,back:247-front},supportYmm:300,bottomYmm:300,gapMm:0,overlapMm:8,
  shoulderClearanceMm:0,seated:true,notes:['private-row-note'],
})));
const items=[...rows.map(({key,host})=>({id:'pin',key,panel:host})),{id:'button',key:'handle',panel:'door'}]
  .map(p=>({...p,maker:'Фабрика',title:'Образец',article:p.id,axes:1}));
const file:HardwareTrial={revisionId,sha256,b3d,sourceSha,callId,hardware:{items,axes:items.length}};
const placements=items.map(({id,key,panel})=>({id,key,panel,side:'front',uMm:0,vMm:0}));
const mounted={revisionId,sha256,releaseAllowed:false,created:true,count:items.length,baseCall:null,axes:items.length,placements};
const keys=rows.map(r=>r.key);
const args={panel:'shelf',sha256,keys};
const measured={rows,notes:['private-report-note']};
const result={revisionId,sha256,measured,placements:[],releaseAllowed:false,note:'private-top-note'};

function assistant(id:string,name:string,arguments_:object):AssistantMessage{
  return {role:'assistant',api:'openai-responses',provider:'openai',model:'test',timestamp:1,
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    stopReason:'toolUse',content:[{type:'toolCall',id,name,arguments:{...arguments_}}]};
}
function receipt(toolCallId:string,toolName:string,value:unknown):Message{
  return {role:'toolResult',toolCallId,toolName,isError:false,timestamp:2,content:[{type:'text',text:JSON.stringify(value)}]};
}
const event=(seq:number,event:Record<string,unknown>):Entry=>({key:'step-'+seq,seq,at:'',event:{jobId,...event}});
const end=(seq:number,id:string,tool='plan_support')=>event(seq,{kind:'progress',activity:{type:'tool_end',tool,id,ok:true}});
const history:Message[]=[
  assistant('old','plan_support',{...args,sha256:sourceSha}),receipt('old','plan_support',{...result,sha256:sourceSha}),
  assistant(callId,'mount_hardware',{placements}),receipt(callId,'mount_hardware',mounted),
  assistant('final','plan_support',args),receipt('final','plan_support',result),
];
const events=[event(1,{kind:'start'}),end(2,'old'),end(3,callId,'mount_hardware'),end(4,'final'),
  event(5,{kind:'end',status:'completed',revisionId})];
function read(messages=history,proof=events,trial=file){return bearingReceipt(messages,proof,snapshot,trial);}
function replace(value:unknown,arguments_:object=args){
  return [...history.slice(0,4),assistant('final','plan_support',arguments_),receipt('final','plan_support',value)];
}

it('показывает четыре фактических контакта после обычного монтажа, без планов и служебных данных',()=>{
  const saved=read();
  expect(saved?.complete).toBe(true);
  expect(saved?.report.rows.map(r=>r.key)).toEqual(keys);
  const api=visibleHardware(history,new Set(),new Set(),new Set([callId]),snapshot,file,[],saved?.report);
  expect(api?.bearings?.rows.map(r=>r.host)).toEqual(['Боковина №1','Боковина №1','Боковина №2','Боковина №2']);
  expect(api?.bearings?.rows.every(r=>r.panel==='Съёмная деталь'&&r.seated)).toBe(true);
  expect(JSON.stringify(api?.bearings)).not.toMatch(/hidden-|private-|shelf|positionMm|sha256|toolCallId|placements/u);
  expect(file.bearings).toBeUndefined();
});

it('различает подмножество и повторный замер тех же опор, не размножая их и не обещая полный контакт',()=>{
  const partial=read(replace({...result,measured:{rows:rows.slice(0,2),notes:[]}}, {...args,keys:keys.slice(0,2)}));
  expect(partial?.complete).toBe(false);
  expect(partial?.report.rows).toHaveLength(2);
  expect(partial?.report.notes.join(' ')).toMatch(/часть|не все|непол/iu);
  const repeats=[...history,assistant('again','plan_support',{panel:'shelf'}),receipt('again','plan_support',result)];
  const proof=[...events.slice(0,-1),end(5,'again'),event(6,{kind:'end',status:'completed',revisionId})];
  expect(read(repeats,proof)?.report.rows).toHaveLength(4);
  expect(read(repeats,proof)?.complete).toBe(true);
  const gap={...rows[0],supportYmm:299.025521,gapMm:.974479,seated:false};
  const real=read(replace({...result,measured:{rows:[gap,...rows.slice(1)],notes:[]},planned:bearingReport(rows)}));
  expect(real?.report.rows[0].gapMm).toBeCloseTo(.974479,6);
  expect(real?.complete).toBe(false);
});

it('не считает полным выбор с пропущенным замером опоры другой карты',()=>{
  const missing=read(replace(result,{...args,keys:[...keys,'handle']}));
  expect(missing?.report.rows).toHaveLength(4);
  expect(missing?.complete).toBe(false);
  expect(missing?.report.notes.join(' ')).toMatch(/часть|не все|непол/iu);
});

it('отличает замер всех позиций от старой выборки без ключей и не доверяет тексту ошибок',()=>{
  const all={panel:args.panel,sha256};
  for(const request of [all,{...all,keys:[]}]){
    const legacy=read(replace(result,request));
    expect(legacy?.report.rows).toHaveLength(4);
    expect(legacy?.complete).toBe(false);
    expect(legacy?.report.notes.join(' ')).toMatch(/часть|не все|непол/iu);
    expect(JSON.stringify(legacy?.report)).not.toContain('private-report-note');
    const current=read(replace({...result,measuredKeys:keys},request));
    expect(current?.complete).toBe(true);
    const omitted=read(replace({...result,measuredKeys:[...keys,'handle']},request));
    expect(omitted?.report.rows).toHaveLength(4);
    expect(omitted?.complete).toBe(false);
  }
  const last={...rows[0],key:'handle',host:'door'};
  const every=read(replace({...result,measured:{...measured,rows:[...rows,last]}},all));
  expect(every?.complete).toBe(true);
  expect(read()?.complete).toBe(true);
});

it('не смешивает выбранные ключи с чужими, повторными или не совпавшими в замере',()=>{
  for(const measuredKeys of [null,1,[1],[],keys.slice(1),[...keys,'absent'],[...keys,keys[0]]]){
    expect(read(replace({...result,measuredKeys},{panel:args.panel}))).toBeUndefined();
  }
  const full=[...keys,'handle'];
  expect(read(replace({...result,measuredKeys:full}))).toBeUndefined();
  expect(read(replace({...result,measuredKeys:keys},{...args,keys:full}))).toBeUndefined();
  expect(read(replace({...result,measuredKeys:[...keys].reverse()}))?.complete).toBe(true);
});

it('сопоставляет явные дозамеры разных карт одной выдачи и не приписывает замер пропущенной опоре',()=>{
  const first=replace({...result,measuredKeys:[...keys,'handle']},{panel:args.panel});
  const proof=[...events.slice(0,-1),end(5,'second'),event(6,{kind:'end',status:'completed',revisionId})];
  const last={...rows[0],key:'handle',host:'door'};
  const again=(rows:BearingReport['rows'])=>read([...first,
    assistant('second','plan_support',{...args,keys:['handle']}),
    receipt('second','plan_support',{...result,measuredKeys:['handle'],measured:{...measured,rows}})],proof);
  expect(again([])?.complete).toBe(false);
  expect(again([last])?.complete).toBe(true);
  expect(again([last])?.report.rows).toHaveLength(5);
});

it('не принимает чужой или запоздавший результат, неоднозначный вызов и значения вне измеренной сборки',()=>{
  const badArgs=[{panel:'door'},{sha256:sourceSha},{keys:keys.slice(1)},{keys:[...keys,keys[0]]},{keys:['missing']}];
  for(const patch of badArgs)expect(read(replace(result,{...args,...patch}))).toBeUndefined();
  for(const patch of [{sha256:sourceSha},{revisionId:'other'},{releaseAllowed:true},{measured:undefined,planned:measured},
    {measured:{...measured,other:1}},{measured:{...measured,rows:[rows[0],rows[0]]}}])
    expect(read(replace({...result,...patch}))).toBeUndefined();
  for(const patch of [{key:'missing'},{panel:'other'},{host:'r'},{panel:'door'},{gapMm:1},{overlapMm:-3},
    {fromEdgesMm:{left:3,right:4}},{extra:1}]){
    const altered={...measured,rows:[{...rows[0],...patch},...rows.slice(1)]};
    expect(read(replace({...result,measured:altered}))).toBeUndefined();
  }
  for(const wrong of [
    [...history,history[5]],[...history,history[4]],history.slice(0,-1),
    [...history.slice(0,4),history[5]],
    [...history.slice(0,4),assistant('final','other',args),history[5]],
    [...history.slice(4),...history.slice(0,4)],
    [...history.slice(0,3),receipt(callId,'mount_hardware',{...mounted,sha256:sourceSha}),...history.slice(4)],
    [...history.slice(0,-1),receipt('final','other',result)],
    [...history.slice(0,-1),{...history[5],isError:true} as Message],
  ])expect(read(wrong)).toBeUndefined();
  for(const proof of [
    events.filter(e=>e.seq!==4),[...events.slice(0,3),end(4,'final','other'),events[4]],
    [events[0],end(2,'final'),events[2],events[4]],
    [...events.slice(0,3),event(4,{...events[3].event,jobId:'other'}),events[4]],
    [...events.slice(0,3),event(4,{kind:'progress',activity:{type:'tool_end',tool:'plan_support',id:'final',ok:false}}),events[4]],
    [...events.slice(0,4),end(5,'final'),event(6,{kind:'end',status:'completed',revisionId})],
  ])expect(read(history,proof)).toBeUndefined();
});

it('оставляет приоритет подтверждённым адресным назначениям файла',()=>{
  const own=bearingReport(rows.map(r=>({...r,notes:[],overlapMm:7.5})));
  const trial={...file,bearings:own,hardware:{...file.hardware,items:items.map((item,i)=>i<4?
    {...item,bearing:{panel:'shelf',edge:'front' as const,offsetMm:rows[i].fromEdgesMm.front!}}:item)}};
  expect(read(history,events,trial)?.report).toEqual(own);
  expect(read(history,events,trial)?.complete).toBe(true);
});
