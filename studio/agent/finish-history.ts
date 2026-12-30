import type {Message} from '@earendil-works/pi-ai';
import {z} from 'zod';
import type {MountReceipt} from './repeat-mounts.js';

const key=z.string().uuid();
const digest=z.string().regex(/^[0-9a-f]{64}$/u);
const step=z.object({
  tool:z.enum(['assess_runner','join_panels','mount_hardware']),id:key,
  body:z.string().min(2),durationMs:z.number().int().nonnegative(),
}).strict();
const stored=z.object({
  version:z.literal(1),callId:z.string().min(1),revisionId:key,sha256:digest,
  receipts:z.array(step).min(1).max(3),
}).strict();

export function receiptMessages(steps:readonly MountReceipt[],timestamp:number):Message[]{
  return steps.map(r=>({role:'toolResult',toolName:r.tool,toolCallId:r.id,isError:false,timestamp,
    content:[{type:'text',text:r.body}]}));
}

// В диалоге модель видит только результат правки. Измерения внутренних
// операций хранятся отдельно в details и разворачиваются только для сверки
// монтажных назначений и прав на конкретный файл. Журнал Pi не изменяется.
export function mountHistory(history:readonly Message[]):Message[]{
  const results:Message[]=[];
  for(const entry of history){
    results.push(entry);
    if(entry.role!=='toolResult'||entry.toolName!=='finish_panels'||entry.isError!==false||
       entry.content.length!==1||entry.content[0].type!=='text')continue;
    const parsed=stored.safeParse(entry.details);
    if(!parsed.success)continue;
    const {callId,revisionId,sha256,receipts}=parsed.data;
    if(entry.toolCallId!==callId||new Set(receipts.map(r=>r.id)).size!==receipts.length||
      new Set(receipts.map(r=>r.tool)).size!==receipts.length)continue;
    try{
      const answer=JSON.parse(entry.content[0].text);
      if(!answer||answer.created!==true||answer.releaseAllowed!==false||
         answer.revisionId!==revisionId||answer.sha256!==sha256)continue;
      let previous:string|undefined;
      let order=-1;
      for(const row of receipts){
        const index=step.shape.tool.options.indexOf(row.tool);
        const body=JSON.parse(row.body);
        const file=row.tool==='assess_runner'?body.trial:body;
        if(!file?.created||body.releaseAllowed!==false||order>=index||
          !digest.safeParse(file.sha256).success)throw Error();
        if(row.tool==='assess_runner'){
          if(!body.checks.length||body.checks.some((c:{report?:{revisionId?:unknown}})=>c.report?.revisionId!==revisionId))throw Error();
        }else if(body.revisionId!==revisionId||(row.tool==='mount_hardware'?body.baseCall:body.runnerCallId)!==(previous??null))throw Error();
        previous=row.id;
        order=index;
        if(row===receipts.at(-1)&&file.sha256!==sha256)throw Error();
      }
      results.push(...receiptMessages(receipts,entry.timestamp));
    }catch{ /* Неполные результаты не подтверждают выдачу. */ }
  }
  return results;
}
