import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {arr,map,obj,oneOf,opt,str,unsafe} from '@earendil-works/pi-schema';
import type {Program} from '../kernel/runtime/program.js';
import {placement,prepareCopy,type Library} from '../library/tools.js';
import type {MountMemory} from './mount-memory.js';
import type {Progress} from './loop.js';
import {InstallationConflict,type Snapshot,type Workspace} from './workspace.js';
import type {TrialFile} from './archive.js';
import {mountHistory,acceptMounts,verifyMounts} from './finish-history.js';
import {adaptMounts} from './repeat-mounts.js';
import {AdaptMountError} from './adapt-mounts.js';
import {compare} from './compare.js';
import {trialAccess} from './joint-tools.js';
import {panelReader} from './panel-tools.js';

const parameters=obj({
  copies:opt(arr(placement,{description:'Установки из preview_node. В build(copies, ...) параметр copies содержит новые панели для s.panel(**p). Без этого поля действующие установки сохраняются, [] отсоединяет их.'})),
  source:opt(str({description:'Полный текст Python с функцией build. Пропусти, чтобы использовать текущий текст.'})),
  params:opt(unsafe<Program['params']>(map(unsafe(),{description:'Полный словарь аргументов build. Если пропустить, сохраняются предыдущие.'}))),
  base:opt(str({description:'ID изменяемой версии, если известен.'})),
  mounting:opt(oneOf(['adapt','replan'] as const,{description:'adapt по умолчанию пересчитывает прежние назначения. replan только для перепроектирования узлов, требует их новой установки.'})),
  prepared:opt(str({description:'Номер подготовленной геометрии из отказа adapt для продолжения через replan без повторного запуска программы.'})),
});

type Adapted=Awaited<ReturnType<typeof adaptMounts>>;
type Checked={
  rebuilt:Adapted;
  changed:ReturnType<typeof compare>;
  panelSummary:ReturnType<MountMemory['panels']>['summary'];
  access?:ReturnType<typeof trialAccess>;
};

export type SaveMountPlan=(snapshot:Snapshot,file:TrialFile)=>void;
export function buildTool(space:Workspace,memory:MountMemory,library:Library|undefined,
  messages:()=>readonly Message[],progress?: (event:Progress)=>void|Promise<void>,onReplan?:SaveMountPlan):AgentTool<typeof parameters>{
  let preparedFrom:{id:string;sha256:string}|undefined;
  return {
    name:'build_model',label:'Построение и проверка B3D',
    description:'Выполнить программу в отдельной среде и проверить записанный B3D. У существующей сборки по умолчанию переносит направляющие, стыки, ручки и присадку с пересчётом по новой геометрии. При конфликте прежний вариант остаётся на месте.',
    parameters,replay:'never',
    execute:async(callId,{copies,mounting='adapt',prepared,...program},signal)=>{
      signal?.throwIfAborted();
      const current=space.current;
      if(program.base!==undefined&&program.base!==current?.id)
        throw Error('Проверьте текущую редакцию перед изменением.');
      const origin=current&&mounting==='replan'?memory.installationSource(current):undefined;
      if(prepared!==undefined){
        if(mounting!=='replan'||copies!==undefined||program.source!==undefined||program.params!==undefined)
          throw Error('Для подготовленной геометрии укажите только prepared, mounting=replan и при необходимости base.');
        if(!current||!origin||preparedFrom?.id!==prepared||preparedFrom.sha256!==origin.sha256||
           memory.preview(current)?.file.sha256!==origin.sha256)
          throw Error('После расчёта изменился вариант фурнитуры. Проверьте текущую сборку.');
        space.replan(prepared,program.base,signal);
      }else{
        const input=copies?{...program,copies:copies.map(c=>prepareCopy(library,c))}:program;
        const selected=current&&mounting==='adapt'?memory.preview(current):undefined;
        if(mounting==='adapt'&&(!selected&&memory.hasPlan||selected?.state==='pending'))
          throw Error('Прежний монтаж ещё не подтверждён. Заверши его или пересчитай с mounting=replan и укажи установки заново.');
        preparedFrom=undefined;
        if(!selected){
          await space.build(input,signal);
        }else{

          const history=mountHistory(messages(),memory);
          let checked:Checked|undefined;
          const snapshot=await space.build(input,signal,async(before,after)=>{
            try{
              const rebuilt=await adaptMounts(before,after,selected.file,history,library,signal);
              verifyMounts('build_model',callId,rebuilt,after);
              const changed=compare(before,after);
              const {file}=rebuilt;
              const panelSummary=panelReader()(after,file,'ready').summary;
              const access='joints'in file||'hardware'in file?trialAccess(file,after):undefined;
              checked={rebuilt,changed,panelSummary,access};
            }catch(error){
              signal?.throwIfAborted();
              preparedFrom={id:after.id,sha256:selected.file.sha256};
              throw new InstallationConflict(error instanceof AdaptMountError?error.message:
                'Не удалось подтвердить прежние монтажные назначения и их перенос.');
            }
          });
          if(!checked)throw Error('Перенос монтажа не подтверждён.');
          const {rebuilt,changed,panelSummary,access}=checked;
          const details=await acceptMounts('build_model',callId,rebuilt,memory,progress);
          const result={...space.inspect(),created:true,releaseAllowed:false,mounting:'adapt',
            revisionId:snapshot.id,sha256:rebuilt.file.sha256,assembly:memory.summary(),panelSummary,
            ...access,changes:{added:changed.added,removed:changed.removed,changed:changed.changed},
            note:'Прежние назначения пересчитаны. Проверь новое положение узлов, доступ и комплектность. Для новых деталей при необходимости добавь крепления.'};
          return {content:[{type:'text',text:JSON.stringify(result)}],details};
        }
      }
      const result=space.inspect();
      const layers=memory.summary().layers;
      preparedFrom=undefined;
      if(layers.length){
        if(origin&&current)onReplan?.(current,origin);
        memory.replan();
      }
      return {content:[{type:'text',text:JSON.stringify(layers.length?{...result,
        releaseAllowed:false,mounting:'replan',previous:layers,
        note:'Построена геометрия без прежнего монтажа. Установи нужные узлы с учётом новых размеров и проверь результат.'}:result)}],
        details:undefined};
    },
  };
}
