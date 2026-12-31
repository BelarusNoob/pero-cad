import {createHash} from 'node:crypto';
import type {Message} from '@earendil-works/pi-ai';
import type {TrialFile} from './archive.js';
import {runnerSites,type RunnerSites} from '../kernel/runner-site-report.js';

export function fittedRunner(file:TrialFile){
  const base='hardware'in file?file.basis:file;
  return base&&'joints'in base?base.runner:base;
}

// Проверяем саму выдачу. SHA пары до добавления стяжек и ручек здесь
// недостаточно, даже когда номера и названия всех деталей совпадают.
export function readRunnerSites(value:unknown,file:TrialFile):RunnerSites|undefined{
  if(value===undefined)return;
  const stamp=fittedRunner(file);
  if(!stamp)return;
  const parsed=runnerSites.safeParse(value);
  if(!parsed.success)return;
  const report=parsed.data;
  if(report.sha256!==file.sha256||report.article!==stamp.article||report.drawers.length!==stamp.drawerKeys.length||
     report.drawers.reduce((count,drawer)=>count+drawer.rails.length+drawer.hooks.length,0)>stamp.runnerAxes)return;
  return report;
}

// При осмотре прежде выданной сборки дополнительные числа можно открыть
// в её отчёте. Чужой ответ, текст из чата или результат другого вызова
// не заменяют измерение. Закрытая квитанция не попадает в ответ модели.
export function inspectionKey(id:string,file:TrialFile,body:string){
  return createHash('sha256').update(JSON.stringify(['runner-measurement-1',id,
    file.revisionId,file.callId,file.sha256,body])).digest('hex');
}

export function inspectedSites(history:readonly Message[],id:string,file:TrialFile):RunnerSites|undefined{
  const entries=history.filter(m=>m.role==='toolResult'&&m.toolCallId===id);
  const result=entries[0];
  if(entries.length!==1||result?.role!=='toolResult'||result.isError!==false||result.toolName!=='inspect_runner_mounts'||
      result.content.length!==1||result.content[0]?.type!=='text')return;
  const body=result.content[0].text;
  if(result.details!==inspectionKey(id,file,body))return;
  try{
    const reply=JSON.parse(body);
    if(reply.sha256===file.sha256&&reply.releaseAllowed===false)
      return readRunnerSites(reply.runnerSites,file);
  }catch{ /* Неполные результаты не подтверждают замер. */ }
}
