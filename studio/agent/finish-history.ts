import {createHash} from 'node:crypto';
import type {Message} from '@earendil-works/pi-ai';
import {z} from 'zod';
import {verifyTrial,type TrialFile} from './archive.js';
import type {Progress} from './loop.js';
import type {MountMemory} from './mount-memory.js';
import type {MountReceipt} from './repeat-mounts.js';
import type {Snapshot} from './workspace.js';

const key=z.string().uuid();
const digest=z.string().regex(/^[0-9a-f]{64}$/u);
const step=z.object({
  tool:z.enum(['assess_runner','join_panels','mount_hardware']),id:key,
  body:z.string().min(2),durationMs:z.number().int().nonnegative(),
}).strict();
const legacy=z.object({
  version:z.literal(1),callId:z.string().min(1),revisionId:key,sha256:digest,
  receipts:z.array(step).min(1).max(3),
}).strict();
const stored=z.discriminatedUnion('version',[
  legacy,legacy.extend({version:z.literal(2),tool:z.literal('build_model')}),
]);
type Details=z.infer<typeof stored>;
type Tool='finish_panels'|'build_model';
type Rebuilt={file:TrialFile;receipts:MountReceipt[]};
const recent=new WeakMap<MountMemory,Details>();
const failure='Не удалось подтвердить монтаж в новой редакции. Проверьте исходную сборку и её установки.';
const labels={
  assess_runner:'Проверка прежних направляющих',
  join_panels:'Повторная сверка крепежа',
  mount_hardware:'Восстановление установленной фурнитуры',
};

export function receiptMessages(steps:readonly MountReceipt[],timestamp:number):Message[]{
  return steps.map(r=>({role:'toolResult',toolName:r.tool,toolCallId:r.id,isError:false,timestamp,
    content:[{type:'text',text:r.body}]}));
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error(failure);
}

// Каждый слой относится к этой редакции и должен продолжать предыдущий
// по ID и хешу. У старых квитанций хеш промежуточного файла необязателен.
function verifySteps(details:Details,file?:TrialFile){
  const {revisionId,sha256,callId,receipts}=details;
  const basis=file&&'hardware'in file?file.basis:file;
  const layers={
    assess_runner:basis&&'joints'in basis?basis.runner:basis,
    join_panels:basis&&'joints'in basis?basis:undefined,
    mount_hardware:file&&'hardware'in file?file:undefined,
  };
  if(file)check(Object.values(layers).filter(Boolean).length===receipts.length);
  const seen=new Set([callId]);
  let previous:{id:string;sha256:string}|undefined;
  let order=-1;
  for(const row of receipts){
    const index=step.shape.tool.options.indexOf(row.tool);
    const raw=JSON.parse(row.body);
    const result=row.tool==='assess_runner'?raw.trial:raw;
    check(index>order&&!seen.has(row.id)&&result?.created===true&&raw.releaseAllowed===false&&
      digest.safeParse(result.sha256).success);
    if(file){
      const layer=layers[row.tool];
      check(layer?.callId===row.id&&(layer.sha256===undefined||layer.sha256===result.sha256));
    }
    if(row.tool==='assess_runner'){
      check(raw.installed===false&&Array.isArray(raw.checks)&&raw.checks.length>0&&raw.checks.length===result.drawers);
      for(const [i,c] of raw.checks.entries())
        check(c.index===i&&c.report?.revisionId===revisionId&&c.report.status==='candidate'&&
          c.report.releaseAllowed===false&&c.report.drillingVerified===false);
    }else{
      const hardware=row.tool==='mount_hardware';
      const parent=hardware?raw.baseCall:raw.runnerCallId;
      const hash=hardware?raw.baseSha256:raw.runnerSha256;
      check(raw.revisionId===revisionId&&parent===(previous?.id??null)&&
        (hash===previous?.sha256||details.version===1&&hash===undefined));
    }
    previous={id:row.id,sha256:result.sha256};
    seen.add(row.id);
    order=index;
  }
  check(previous?.sha256===sha256);
}

// Проверка до фиксации головы Workspace не меняет ни память, ни историю.
export function verifyMounts(tool:Tool,callId:string,{file,receipts}:Rebuilt,snapshot?:Snapshot):Details{
  try{
    if(snapshot){
      verifyTrial(file,snapshot);
      check(createHash('sha256').update(snapshot.artifact.b3d).digest('hex')===file.sourceSha);
    }else check(Buffer.isBuffer(file.b3d)&&createHash('sha256').update(file.b3d).digest('hex')===file.sha256);
    const details=stored.parse({...(tool==='finish_panels'?{version:1}:{version:2,tool}),
      callId,revisionId:file.revisionId,sha256:file.sha256,receipts});
    verifySteps(details,file);
    return details;
  }catch{throw Error(failure);}
}

export async function acceptMounts(tool:Tool,callId:string,rebuilt:Rebuilt,memory:MountMemory,
  progress?:(event:Progress)=>void|Promise<void>){
  const details=verifyMounts(tool,callId,rebuilt);
  memory.adopt(rebuilt.file,receiptMessages(details.receipts,Date.now()));
  recent.set(memory,structuredClone(details));
  for(const {tool,id,durationMs} of details.receipts){
    await progress?.({type:'tool_start',id,tool,label:labels[tool]});
    await progress?.({type:'tool_end',id,tool,ok:true,durationMs});
  }
  return details;
}

// В диалоге модель видит только результат правки. Измерения внутренних
// операций хранятся отдельно в details и разворачиваются только для сверки
// монтажных назначений и прав на конкретный файл. Журнал Pi не изменяется.
export function mountHistory(history:readonly Message[],memory?:MountMemory):Message[]{
  const results:Message[]=[];
  let direct=memory&&recent.get(memory);
  for(const entry of history){
    results.push(entry);
    if(entry.role!=='toolResult')continue;
    if(direct&&(entry.toolCallId===direct.callId||direct.receipts.some(row=>row.id===entry.toolCallId)))
      direct=undefined;
    if(!['finish_panels','build_model'].includes(entry.toolName)||entry.isError!==false||
       !Array.isArray(entry.content)||entry.content.length!==1||entry.content[0]?.type!=='text')continue;
    const parsed=stored.safeParse(entry.details);
    if(!parsed.success)continue;
    const details=parsed.data;
    const {callId,revisionId,sha256,receipts}=details;
    if(entry.toolName!==(details.version===1?'finish_panels':details.tool)||entry.toolCallId!==callId)continue;
    try{
      const answer=JSON.parse(entry.content[0].text);
      if(!answer||answer.created!==true||answer.releaseAllowed!==false||
         answer.revisionId!==revisionId||answer.sha256!==sha256||
         (details.version===2&&answer.id!==undefined&&answer.id!==revisionId))continue;
      verifySteps(details);
      results.push(...receiptMessages(receipts,entry.timestamp));
    }catch{ /* Неполные результаты не подтверждают выдачу. */ }
  }
  // При прямом вызове без цикла Pi в переписке ещё нет результата.
  // Архив и HTTP не передают memory и не используют это дополнение.
  if(direct)results.push(...receiptMessages(direct.receipts,Date.now()));
  return results;
}
