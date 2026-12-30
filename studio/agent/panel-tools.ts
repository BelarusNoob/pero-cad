import {createHash} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {int,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {panelSheet,type PanelCard,type PanelSheet} from '../kernel/panel-sheet.js';
import {linkSheet} from '../kernel/panel-identity.js';
import type {Snapshot,Workspace} from './workspace.js';
import type {TrialFile} from './archive.js';
import type {MountMemory} from './mount-memory.js';

type State='pending'|'ready'|'saved';
type Summary={
  state:State|'sketch'|'invalid'|'empty';revisionId?:string;sha256?:string;coverage:PanelSheet['coverage'];
  panelCount:number|null;catalogHoles:number|null;edgeHoles:number|null;bandHoles:number|null;
  withoutCatalog:number|null;withoutCatalogIds?:string[];bandHoleIds?:string[];notes:string[];
};
type Reading={summary:Summary;panels:PanelCard[]};
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');

function unavailable(note:string,revisionId?:string):Reading{
  return {summary:{state:revisionId?'invalid':'empty',revisionId,coverage:'unavailable',
    panelCount:null,catalogHoles:null,edgeHoles:null,bandHoles:null,withoutCatalog:null,notes:[note]},panels:[]};
}

function expected(file:TrialFile){
  const base='hardware'in file?file.basis:file;
  const joints=base&&'joints'in base?base.joints.axes:0;
  const runner=base&&'joints'in base?base.runner:base;
  return joints+(runner?.runnerAxes??0)+('hardware'in file?file.hardware.axes:0);
}

// В памяти храним одну распакованную ведомость. Перед каждой страницей заново
// сверяем байты и редакцию, даже если агент уже читал этот файл в текущем ходе.
export function panelReader(){
  let cached:{sha256:string;sheet:PanelSheet}|undefined;
  return (snapshot?:Snapshot,selected?:TrialFile,state:State='ready'):Reading=>{
    if(!snapshot)return unavailable('Пока нет изделия. Сначала построй модель.');
    const {id,artifact}=snapshot;
    const file=selected?.revisionId===id?selected:undefined;
    const bytes=file?.b3d??artifact.b3d;
    const sha256=file?.sha256??artifact.hashes.b3d;
    if(!Buffer.isBuffer(artifact.b3d)||sha(artifact.b3d)!==artifact.hashes.b3d||
       file&&(file.sourceSha!==artifact.hashes.b3d||!Buffer.isBuffer(file.b3d)||sha(file.b3d)!==file.sha256||
         'hardware'in file&&file.basis&&(file.basis.sourceSha!==file.sourceSha||file.basis.revisionId!==id)))
      return unavailable('Не подтверждена связь файла с эскизом или контрольная сумма. Проверь редакцию.',id);
    if(cached?.sha256!==sha256)cached={sha256,sheet:panelSheet(bytes)};
    if(cached.sheet.coverage==='unavailable')return unavailable('В этом файле не удалось подтвердить состав и поля плит.',id);
    const sheet=linkSheet(cached.sheet,snapshot.result.scene.panels,file?expected(file):undefined);
    if(sheet.coverage==='unavailable')
      return unavailable('Не подтверждены идентификаторы панелей или число осей в этой редакции.',id);
    const {panels}=sheet;
    const notes:string[]=[];
    if(!file)notes.push('Это эскиз. Монтажные назначения других сборок в нём не учитываются.');
    if(file&&state==='pending')notes.push('Промежуточный файл. После установки остальных узлов сверь итоговую сборку.');
    const checked=sheet.coverage==='checked';
    const catalogHoles=checked?panels.reduce((s,p)=>s+p.catalogHoles!,0):null;
    const edgeHoles=checked?panels.reduce((s,p)=>s+p.edgeHoles!,0):null;
    const bandHoles=checked?panels.reduce((s,p)=>s+p.bands.reduce((n,b)=>n+b.holes!,0),0):null;
    const unbound=panels.filter(p=>p.catalogHoles===0);
    const sample=(cards:PanelCard[])=>cards.slice(0,4).map(p=>p.sourceId!);
    if(!checked)notes.push('Не подтверждены все адреса отверстий или их привязка к кромкам. Неизвестные значения отмечены null.');
    if(file&&checked&&unbound.length)notes.push('Проверь панели без каталожных осей через inspect_panels с view=withoutCatalog. Возможны другие способы крепления.');
    if(bandHoles)notes.push('Примерка. Для входов через кромку подтверди технологию и порядок обработки. Адреса в inspect_panels с view=bandHoles.');
    const summary:Summary={revisionId:id,sha256,state:file?state:'sketch',coverage:sheet.coverage,
      panelCount:panels.length,catalogHoles,edgeHoles,bandHoles,withoutCatalog:checked?unbound.length:null,
      withoutCatalogIds:file&&checked&&unbound.length?sample(unbound):undefined,
      bandHoleIds:bandHoles?sample(panels.filter(p=>p.bands.some(b=>b.holes))):undefined,notes};
    return {summary,panels};
  };
}

const input=obj({
  view:opt(oneOf(['summary','panels','sizes','bands','bandHoles','withoutCatalog'])),
  sourceId:opt(str({description:'ID панели в программе'})),panelId:opt(int({minimum:1,description:'Номер панели в файле'})),
  offset:opt(int({minimum:0})),limit:opt(int({minimum:1,maximum:30})),
  sha256:opt(str({description:'Для следующей страницы передай хеш предыдущего ответа'})),
});

export function panelTool(space:Workspace,memory:MountMemory):AgentTool<typeof input>{
  return {
    name:'inspect_panels',label:'Проверка панелей и кромок',replay:'safe',parameters:input,
    description:'Ведомость выбранного файла. Без аргументов сводка. panels — материал, толщина, направление текстуры и отверстия. sizes — локальный контур, готовый размер и условный расчёт заготовки с учётом обработки торцов. bands — участки кромки, segment с нуля. bandHoles — входы через кромку. withoutCatalog — панели без каталожных осей. По sourceId или panelId можно сузить список. Для продолжения передай next как offset и тот же sha256.',
    execute:async(_id,{sourceId,panelId,view,sha256,offset=0,limit=12})=>{
      const {summary,panels}=memory.panels(space.current);
      if(sha256!==undefined&&sha256!==summary.sha256)throw Error('Файл изменился. Запроси сводку и начни чтение заново.');
      const mode=view??(sourceId!==undefined||panelId!==undefined?'panels':'summary');
      const result=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],details:undefined});
      if(mode==='summary')return result(summary);
      if(summary.coverage==='unavailable'||summary.coverage==='partial'&&(mode==='bandHoles'||mode==='withoutCatalog'))
        return result({...summary,view:mode,rows:[],total:null});
      const candidates=panels.filter(p=>(sourceId===undefined||sourceId===p.sourceId)&&(panelId===undefined||panelId===p.panelId));
      const size=Math.max(1,Math.min(30,limit));
      const rows:unknown[]=[];
      let total=0;
      for(const row of candidates){
        const {bands,sizes,...panel}=row;
        if(mode==='sizes'){
          if(total++>=offset&&rows.length<size)
            rows.push({panelId:panel.panelId,sourceId:panel.sourceId,name:panel.name,sizes:sizes??null});
        }else if(mode==='bands'||mode==='bandHoles'){
          for(const band of bands){
            if(mode==='bandHoles'&&!band.holes)continue;
            if(total++>=offset&&rows.length<size)
              rows.push({panelId:panel.panelId,sourceId:panel.sourceId,name:panel.name,band});
          }
        }else if(mode!=='withoutCatalog'||panel.catalogHoles===0){
          if(total++>=offset&&rows.length<size)rows.push({...panel,bandCount:bands.length});
        }
      }
      const notes=mode==='sizes'?[...summary.notes,
        'Размеры по локальным осям U и V до поворота панели. trim-assumed — расчёт при подрезке, требует подтверждения технологией и ведомостью раскроя. Не называй его подтверждённым размером для станка.']:summary.notes;
      return result({...summary,notes,view:mode,rows,total,next:offset+rows.length<total?offset+rows.length:undefined});
    },
  };
}
