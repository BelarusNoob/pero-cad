import type {Message} from '@earendil-works/pi-ai';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {HardwareTrial} from '../agent/archive.js';
import {bearingEdges,bearingMeasurements,bearingReport,bearingSite,validBearings,type BearingReport}
  from '../agent/bearing-report.js';
import {storedPlacements} from '../agent/hardware-request.js';
import type {Entry} from '../agent/journal.js';
import type {Snapshot} from '../agent/workspace.js';
import {uniqueCalls} from './runner-receipts.js';

const id=z.string().refine(s=>!!s.trim());
const hash=z.string().regex(/^[a-f0-9]{64}$/u);
const position={key:id,id,panel:id};
const distinctKeys=z.array(id).refine(keys=>new Set(keys).size===keys.length);
const input=z.object({panel:id,sha256:hash.optional(),keys:distinctKeys.optional(),
  placements:z.array(z.object({...position,edge:z.enum(bearingEdges),offsetMm:z.number().finite()}).strict()).optional(),
}).strict();
const answer=z.object({revisionId:id,sha256:hash,releaseAllowed:z.literal(false),measured:bearingMeasurements,
  measuredKeys:distinctKeys.optional(),
  placements:z.array(z.object({...position,bearing:bearingSite}).strict()),
  planned:bearingMeasurements.optional(),note:id,
}).strict();
type Result=Extract<Message,{role:'toolResult'}>;
type Row=BearingReport['rows'][number];

function body(message:Result,tool:string){
  if(message.toolName!==tool||message.isError!==false||!Array.isArray(message.content)||
    message.content.length!==1||message.content[0]?.type!=='text')return;
  try{return JSON.parse(message.content[0].text) as unknown;}catch{return;}
}

// API уже проверил границы выдачи и права. Здесь у операций сверяются ещё
// порядок и уникальность в журнале того хода, который создал монтажный файл.
function measuredCalls(events:readonly Entry[],file:HardwareTrial){
  const job=events[0]?.event.jobId;
  const calls=new Map<string,{tool:unknown;seq:number}|undefined>();
  if(!job||events[0]?.event.kind!=='start')return;
  for(const {seq,event}of events){
    if(event.jobId!==job||event.kind!=='progress')continue;
    const a=event.activity as {type?:string;id?:string;tool?:string;ok?:boolean}|undefined;
    if(a?.type!=='tool_end'||!a.id)continue;
    calls.set(a.id,!calls.has(a.id)&&a.ok===true?{tool:a.tool,seq}:undefined);
  }
  const mount=calls.get(file.callId);
  if(mount?.tool!=='mount_hardware')return;
  const ids=new Set<string>();
  for(const [key,a]of calls)if(a?.tool==='plan_support'&&a.seq>mount.seq)ids.add(key);
  if(ids.size)return ids;
}

// У одного ответа помощника бывает несколько последовательных вызовов.
// Сверяем именно пару вызов/результат. Без исходных аргументов нельзя
// отличить проверку отдельной опоры от проверки всей панели.
function measuredPairs(history:readonly Message[],ids:Set<string>,file:HardwareTrial){
  const unique=uniqueCalls(history,new Set([...ids,file.callId]));
  if(!unique.has(file.callId))return;
  const pairs=new Map<string,{args:unknown;result:Result}>();
  const declared=new Set<string>(),batch=new Map<string,unknown>();
  let mounted=false;
  for(const m of history){
    if(m.role!=='toolResult'){
      batch.clear();
      if(m.role==='assistant')for(const c of m.content){
        if(c.type!=='toolCall'||!ids.has(c.id))continue;
        if(declared.has(c.id)){unique.delete(c.id);pairs.delete(c.id);}
        declared.add(c.id);
        if(c.name==='plan_support')batch.set(c.id,c.arguments);
      }
    }else if(m.toolCallId===file.callId){
      storedPlacements(file,body(m,'mount_hardware'));
      mounted=true;
    }else if(mounted&&unique.has(m.toolCallId)&&batch.has(m.toolCallId)){
      pairs.set(m.toolCallId,{args:batch.get(m.toolCallId),result:m});
    }
  }
  return pairs;
}

export function bearingReceipt(history:readonly Message[],events:readonly Entry[],snapshot:Snapshot,file:HardwareTrial):
  {report:BearingReport;complete:boolean}|undefined{
  try{
    if(file.revisionId!==snapshot.id||file.sourceSha!==snapshot.artifact.hashes.b3d||!validBearings(file))return;
    if(file.bearings)return {report:file.bearings,complete:true};
    const ids=measuredCalls(events,file);
    if(!ids)return;
    const pairs=measuredPairs(history,ids,file);
    if(!pairs?.size)return;
    const items=new Map(file.hardware.items.map(i=>[i.key,i]));
    const panels=new Set(snapshot.result.scene.panels.map(p=>p.id));
    if(items.size!==file.hardware.items.length||panels.size!==snapshot.result.scene.panels.length)return;
    const rows=new Map<string,Row>(),profiles=new Set<string>(),confirmed=new Set<string>();
    for(const {args,result} of pairs.values()){
      const request=input.safeParse(args),response=answer.safeParse(body(result,'plan_support'));
      if(!request.success||!response.success)continue;
      const {panel,keys,sha256}=request.data;
      const data=response.data;
      if(data.revisionId!==snapshot.id||data.sha256!==file.sha256||sha256!==undefined&&sha256!==file.sha256||
        !panels.has(panel))continue;
      // Пустой keys в запросе означает все опоры. В новом ответе measuredKeys
      // перечисляет именно выбранные позиции, включая неудачные замеры.
      const scope=data.measuredKeys??(keys?.length?keys:undefined);
      const selected=new Set(scope);
      if(scope?.some(k=>!items.has(k))||
        keys?.length&&(selected.size!==keys.length||keys.some(k=>!selected.has(k))))continue;
      const measured=data.measured.rows;
      if(new Set(measured.map(r=>r.key)).size!==measured.length||!measured.every(r=>{
        const item=items.get(r.key);
        return item&&!item.pivot&&!item.catalogParts&&item.axes===1&&item.panel===r.host&&
          panels.has(r.host)&&r.panel===panel&&(!scope||selected.has(r.key));
      }))continue;
      // Ошибка измерения может оставить позицию другой карты в запросе,
      // но не в ответе. Она всё равно входит в проверяемый набор опор.
      for(const key of selected)profiles.add(items.get(key)!.id);
      for(const row of measured){
        // Текст из переписки, planned и произвольные заметки не публикуются.
        const clean={...row,notes:[]};
        const previous=rows.get(row.key);
        if(previous&&!isDeepStrictEqual(previous,clean))return;
        rows.set(row.key,clean);
        profiles.add(items.get(row.key)!.id);
        if(scope)confirmed.add(row.key);
      }
    }
    if(!rows.size)return;
    // У старой проверки без списка заметка об ошибке могла быть единственным
    // следом ещё одной карты. Её текст не доказывает состав. Учтём повторные
    // явные замеры тех же строк либо покрытие всего установленного набора.
    const partial=rows.size<items.size&&(confirmed.size!==rows.size||
      file.hardware.items.some(i=>profiles.has(i.id)&&!rows.has(i.key)));
    const report=bearingReport([...rows.values()],partial?['Проверена только часть опор этой сборки.']:[]);
    return {report,complete:!partial&&report.rows.every(r=>r.seated)};
  }catch{
    // Недоступное измерение не отменяет права на выдачу самой сборки.
    return;
  }
}
