import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {arr,bool,num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import type {Workspace,Snapshot} from './workspace.js';
import type {Library} from '../library/tools.js';
import type {Progress} from './loop.js';
import type {MountMemory} from './mount-memory.js';
import {verifyFinishChange} from '../kernel/finish-proof.js';
import {effectiveScene,type FinishChange} from './finish-plan.js';
import {repeatMounts,type MountReceipt} from './repeat-mounts.js';
import {mountHistory,receiptMessages} from './finish-history.js';
import {compare,type Comparison} from './compare.js';
import {panelReader} from './panel-tools.js';

const paint=obj({name:str(),color:str({description:'Цвет #RRGGBB'})});
const decor=obj({id:str(),rotationDeg:opt(num()),scaleMm:opt(num()),scaleMmY:opt(num())});
const parameters=obj({
  base:opt(str({description:'ID эскиза, от которого выполняется изменение'})),
  changes:arr(obj({panel:str({description:'ID панели, как в inspect_panels.sourceId'}),
    name:opt(str()),color:opt(str()),decor:opt(decor),grain:opt(oneOf(['u','v','none'] as const)),
    edge:opt(paint),reset:opt(bool()),
  }),{minItems:1}),
});

function scope(snapshot:Snapshot,changes:readonly FinishChange[]){
  const source=effectiveScene(snapshot);
  const materials=new Map(source.materials.map(m=>[m.id,m]));
  const wanted=new Map(changes.map(row=>[row.panel,row]));
  return source.panels.flatMap(panel=>{
    const change=wanted.get(panel.id);
    // В ранней выдаче у кромки оставалось только имя. Когда экспортёр
    // добавляет свойство цвета, сверяем его с прежним назначением ленты.
    if(!change&&!panel.edges.length)return [];
    const legacyColors=panel.edges.map(e=>{
      const {name,color}=materials.get(e.materialId)!;
      return {name,color};
    });
    return [{panel:panel.id,surface:!!(change?.reset||change?.decor||change?.color),
      grain:!!(change?.reset||change?.grain),edge:!!(change?.reset||change?.edge),legacyColors}];
  });
}

const labels={
  assess_runner:'Проверка прежних направляющих',
  join_panels:'Повторная сверка крепежа',
  mount_hardware:'Восстановление установленной фурнитуры',
};

type Rebuilt=Awaited<ReturnType<typeof repeatMounts>>;
export function refinishTool(space:Workspace,memory:MountMemory,library:Library|undefined,
  messages:()=>readonly Message[],progress?:(event:Progress)=>void|Promise<void>):AgentTool<typeof parameters>{
  let recent:MountReceipt[]=[];
  return {
    name:'finish_panels',label:'Изменение отделки и сверка сборки',parameters,replay:'never',
    description:'Быстро поменять только отделку одной или нескольких существующих панелей. Выдай changes по ID, по одной записи на панель. Для цвета нужны name и color, для декора — decor с id из material_catalog и опциональным поворотом картинки rotationDeg. grain меняет локальное направление БАЗИСа u/v, none снимает его. edge меняет название и цвет имеющихся кромок этой панели. reset без других полей снимает назначение поверх программы. Геометрия и присадка проверяются без запуска программы. Сохранённая сборка переносится целиком, повторно вызывать монтаж не нужно.',
    execute:async(callId,{changes,base},signal)=>{
      signal?.throwIfAborted();
      const current=space.current;
      if(!current||base!==undefined&&base!==current.id)throw Error('Проверьте редакцию и ID панелей.');
      const selected=memory.forFinish(current);
      const history=mountHistory(messages());
      const ids=new Set(history.flatMap(m=>m.role==='toolResult'?[m.toolCallId]:[]));
      // Прямые вызовы инструмента, не проходящие через цикл провайдера,
      // также сохраняют назначения до следующей операции.
      history.push(...receiptMessages(recent.filter(r=>!ids.has(r.id)),Date.now()));
      let rebuilt:Rebuilt|undefined;
      let changed:Comparison['changed']|undefined;
      let panelSummary:ReturnType<MountMemory['panels']>['summary']|undefined;
      const snapshot=await space.refinish(changes,async(before,after)=>{
        if(before.id!==current.id)throw Error('Редакция изменилась во время правки.');
        const allowed=scope(before,changes);
        verifyFinishChange(before.artifact.b3d,after.artifact.b3d,allowed);
        // Ошибка сравнения или чтения ведомости должна оставить прежнюю редакцию.
        changed=compare(before,after).changed;
        if(selected){
          try{
            rebuilt=await repeatMounts(before,after,selected,history,library,signal);
            verifyFinishChange(selected.b3d,rebuilt.file.b3d,allowed);
          }catch{
            signal?.throwIfAborted();
            throw Error('Не удалось подтвердить сохранность всех узлов после смены отделки. Прежняя сборка не изменена.');
          }
        }
        panelSummary=panelReader()(after,rebuilt?.file,'ready').summary;
      },signal);
      const {id:revisionId}=snapshot;
      if(rebuilt){
        recent=rebuilt.receipts;
        memory.adopt(rebuilt.file,receiptMessages(recent,Date.now()));
        // Каждая запись соответствует фактически выполненной и проверенной
        // операции ядра. Содержимое её квитанции остаётся в закрытом архиве.
        for(const {tool,id,durationMs} of recent){
          await progress?.({type:'tool_start',id,tool,label:labels[tool]});
          await progress?.({type:'tool_end',id,tool,ok:true,durationMs});
        }
      }
      const sha256=rebuilt?.file.sha256??snapshot.artifact.hashes.b3d;
      const details=rebuilt?{version:1,callId,revisionId,sha256,receipts:recent}:undefined;
      const result={created:true,releaseAllowed:false,revisionId,sha256,
        state:rebuilt?'assembly':'sketch',changed,panelSummary,assembly:memory.summary(),issues:snapshot.artifact.issues};
      return {content:[{type:'text',text:JSON.stringify(result)}],details};
    },
  };
}
