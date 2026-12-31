import {createHash} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {obj,opt,str} from '@earendil-works/pi-schema';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {auditBoring} from '../kernel/boring-audit.js';
import {measureRunnerSites} from '../kernel/runner-site-report.js';
import {readHardware} from '../library/hardware-catalog.js';
import type {RunnerCatalog} from '../library/runner-catalog.js';
import {verifyTrial,type TrialFile} from './archive.js';
import {mountHistory} from './finish-history.js';
import type {MountMemory} from './mount-memory.js';
import {mountResponse} from './mount-response.js';
import {fittedRunner,inspectionKey,readRunnerSites} from './runner-proof.js';
import {runnerPlacements,runnerSetup} from './runner-trial.js';
import type {Snapshot,Workspace} from './workspace.js';

// Проверяем назначение по квитанции установки. Координаты и отверстия
// читаем заново из файла, который открыт у человека, со всем крепежом.
// БАЗИС, модель ИИ и повторная генерация мебели здесь не нужны.
export async function inspectRunnerSites(snapshot:Snapshot|undefined,file:TrialFile|undefined,
  catalog:RunnerCatalog|undefined,history:readonly Message[],memory?:MountMemory){
  if(!snapshot||!file||!catalog?.hardware)return;
  const stamp=fittedRunner(file);
  if(!stamp)return;
  try{
    if(!catalog.hardware.templates.some(c=>c.article===stamp.article&&c.maker===stamp.maker&&
      (c.installation?.rails||c.installation?.clips)))return;
    verifyTrial(file,snapshot);
    if(createHash('sha256').update(snapshot.artifact.b3d).digest('hex')!==file.sourceSha)return;
    const receipt=mountResponse(mountHistory(history,memory),stamp.callId,'assess_runner');
    const {card,checks,sha256}=runnerSetup(snapshot,catalog,stamp,receipt);
    if(!card.hardwareId||(!sha256&&!stamp.sha256))return;
    const installation=catalog.hardware.templates.find(c=>c.id===card.hardwareId)?.installation;
    if(!installation?.rails&&!installation?.clips)return;
    const definition=await readHardware(catalog.hardware,card.hardwareId);
    if(!('box'in definition.fit)||definition.maker!==stamp.maker||definition.article!==stamp.article)return;
    const {b3d}=file;
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Установка направляющих');
    const {placements}=runnerPlacements(snapshot,card,definition,checks,scene);
    const report=measureRunnerSites({b3d,definition:{...definition,installation},placements,
      scene,nativeMeshes,audit:auditBoring(b3d)});
    return readRunnerSites(report,file);
  }catch{
    // Дополнительный замер не заменяет и не отменяет проверенный B3D.
    return;
  }
}

const input=obj({sha256:opt(str({description:'Для сверки с ранее осмотренным файлом.'}))});
export function runnerInspection(space:Workspace,memory:MountMemory,catalog:RunnerCatalog,
  messages:()=>readonly Message[]):AgentTool<typeof input>{
  return {
    name:'inspect_runner_mounts',label:'Крепление направляющих',parameters:input,replay:'safe',
    description:'Осмотреть крепление направляющих в показанном B3D. Для каждого ящика rails — отверстия от передней и нижней кромок опоры и сравнение с метками профиля. hooks — присадка задней стенки от ближайшего края и низа. clips — проходы передних фиксаторов от края и переднего торца дна. Это не сверления дна и не выбранные шурупы. Стоит ли зацеп в отверстии физически, по этим замерам неизвестно. Для повторной проверки не переустанавливай узлы.',
    execute:async(id,{sha256},signal)=>{
      signal?.throwIfAborted();
      const current=space.current;
      const file=current&&memory.display(current)?.file;
      if(sha256&&sha256!==file?.sha256)throw Error('Показан другой файл. Сверьте текущую сборку.');
      const runnerSites=await inspectRunnerSites(current,file,catalog,messages(),memory);
      signal?.throwIfAborted();
      const note=runnerSites?undefined:file&&fittedRunner(file)
        ?'Не удалось подтвердить замер для этой карты и редакции. Не принимайте отсутствие замера за отсутствие крепежа.'
        :'В показанном файле не подтверждена установка направляющих.';
      const text=JSON.stringify({sha256:file?.sha256,releaseAllowed:false,runnerSites,note});
      return {content:[{type:'text',text}],details:file&&runnerSites?inspectionKey(id,file,text):undefined};
    },
  };
}
