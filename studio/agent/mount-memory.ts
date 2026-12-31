import {createHash} from 'node:crypto';
import type {Message} from '@earendil-works/pi-ai';
import {verifyTrial,type BaseTrial,type HardwareTrial,type JointTrial,type RunnerTrial,type TrialFile} from './archive.js';
import type {Library} from '../library/tools.js';
import type {Snapshot} from './workspace.js';
import {restoreRunner} from './runner-trial.js';
import {invalidMount as retry,mountResponse as response} from './mount-response.js';
import {panelReader} from './panel-tools.js';
import {installationReport} from './installation-report.js';
import {mountHistory} from './finish-history.js';
import {makeJointTrial,storedLayout,trialAccess} from './joint-tools.js';
import {makeHardwareTrial,storedPlacements} from './hardware-tools.js';

export const layers=['runners','joints','hardware'] as const;
type Layer=typeof layers[number];
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const redoRunner='Сначала восстановите направляющие через assess_runner с assemble.';
const redoJoints='Сначала восстановите стяжки через join_panels. Для прежних стыков используйте update с пустым placements.';
const redoSurface='Завершите сборку через mount_hardware. Для сохранения прежних установок используйте update с пустым placements.';

type Publication=(trial:TrialFile|undefined)=>void;

export function mountMemory(library:Library|undefined,publish:Publication|undefined,
  history:readonly Message[],prior?:TrialFile,onClearAssembly?:(revisionId:string)=>void,onPlacement?:(file:TrialFile)=>void){
  function layersOf(file?:TrialFile){
    const surface=file&&'hardware'in file?file:undefined;
    const base=file&&'hardware'in file?file.basis:file;
    return {surface,joined:base&&'joints'in base?base:undefined,stamp:base&&'joints'in base?base.runner:base};
  }
  history=mountHistory(history);
  let {surface,joined,stamp}=layersOf(prior);
  const wanted=new Set<Layer>();
  function syncLayers(){
    wanted.clear();
    if(stamp)wanted.add('runners');
    if(joined)wanted.add('joints');
    if(surface)wanted.add('hardware');
  }
  syncLayers();
  const getJoints=()=>joined?storedLayout(joined,response(history,joined.callId,'join_panels')):[];
  const getHardware=()=>surface?storedPlacements(surface,response(history,surface.callId,'mount_hardware')):[];
  // Раскладку можно переносить на новую редакцию. Диагностика, напротив,
  // относится только к считанным байтам конкретного файла этой редакции.
  let selected=prior;
  // Последняя полная схема остаётся источником назначений при отклонённой
  // попытке замены. До окончания новой установки она не является выдачей.
  let confirmed=prior;
  const readPanels=panelReader();
  let accessState:'saved'|'pending'|'ready'='saved';
  let measured:ReturnType<typeof trialAccess>|undefined;
  function preview(snapshot:Snapshot):{file:TrialFile;state:typeof accessState}|undefined{
    if(!selected||selected.revisionId!==snapshot.id)return;
    try{
      // Доверие к предыдущей проверке не переносится на новый запрос кадров.
      // Визуализатор получает свою копию и байтов, и вложенных данных монтажа.
      verifyTrial(selected,snapshot);
      if(!Buffer.isBuffer(snapshot.artifact.b3d)||hash(snapshot.artifact.b3d)!==selected.sourceSha)throw Error();
      const {b3d,...metadata}=selected;
      return {file:{...structuredClone(metadata),b3d:Buffer.from(b3d)},state:accessState};
    }catch{
      throw Error('Не удалось подтвердить сборку и её связь с текущим эскизом. Повторите проверку монтажа.');
    }
  }
  function access(snapshot?:Snapshot){
    const file=selected;
    if(!snapshot||!file||!('hardware'in file||'joints'in file)||
      file.revisionId!==snapshot.id||file.sourceSha!==snapshot.artifact.hashes.b3d||
      hash(snapshot.artifact.b3d)!==file.sourceSha||hash(file.b3d)!==file.sha256)return;
    if('hardware'in file&&file.basis&&
       (file.basis.revisionId!==file.revisionId||file.basis.sourceSha!==file.sourceSha))return;
    // У архива может не быть отчёта, а в переписке могут быть иные
    // сборки той же редакции. Для чтения самого файла не пересобираем узлы.
    measured??=trialAccess(file,snapshot);
    return {...measured,accessState};
  }
  let runner:RunnerTrial|undefined;
  let joint:JointTrial|undefined;
  const started=new Set<Layer>();
  let activeSurface=surface;
  const dropHandlers=new Map<Layer,()=>void>();
  function drop(layer:Layer){
    wanted.delete(layer);
    started.delete(layer);
    if(layer==='hardware')activeSurface=undefined;
    if(layer==='runners')runner=undefined;
    if(layer==='joints')joint=undefined;
    dropHandlers.get(layer)?.();
  }
  function clearHardware(snapshot:Snapshot,omit:readonly Layer[]){
    // Очищаем только полный проверенный набор из выбранной редакции. Удаление
    // последней ручки не является разрешением на снятие стяжек или направляющих.
    const expected=activeSurface;
    if(!expected||expected.revisionId!==snapshot.id||expected.sourceSha!==snapshot.artifact.hashes.b3d||
       hash(snapshot.artifact.b3d)!==expected.sourceSha||hash(expected.b3d)!==expected.sha256)throw Error(retry);
    const keepJoint=wanted.has('joints')&&!omit.includes('joints');
    const keepRunner=wanted.has('runners')&&!omit.includes('runners');
    if(keepJoint||keepRunner){
      const exclude=keepJoint?(keepRunner?['hardware']:['hardware','runners']):['hardware','joints'];
      const next=keepJoint?'join_panels с mode=update и placements=[]':'assess_runner с action=assemble и прежними ящиками';
      return 'Для снятия фурнитуры с панелей и сохранения остальных узлов выполните '+next+' и omit='+JSON.stringify(exclude)+'.';
    }
    if(!onClearAssembly)throw Error('Сохранение снятия сейчас недоступно.');
    onClearAssembly(snapshot.id);
    confirmed=selected=measured=undefined;
    for(const layer of layers)drop(layer);
  }
  function begin(layer:Layer){
    selected=undefined;
    measured=undefined;
    publish?.(undefined);
    if(!publish)throw Error('В текущем режиме сборка недоступна.');
    started.add(layer);
    wanted.add(layer);
    if(layer==='runners')runner=undefined;
    if(layer!=='hardware')joint=undefined;
  }
  function finish(layer:Layer,trial:TrialFile,omit:readonly Layer[]=[]){
    for(const key of omit)drop(key);
    if(!wanted.has('runners'))runner=undefined;
    if(!wanted.has('joints'))joint=undefined;
    const pending=layer==='runners'&&wanted.has('joints')?redoJoints:
      layer!=='hardware'&&wanted.has('hardware')?redoSurface:undefined;
    if(!pending){
      confirmed=trial;
      publish?.(trial);
    }
    selected=trial;
    accessState=pending?'pending':'ready';
    onPlacement?.(trial);
    return pending;
  }
  async function restore(snapshot:Snapshot){
    if(!prior||prior.revisionId!==snapshot.id||prior.sourceSha!==snapshot.artifact.hashes.b3d||
      hash(prior.b3d)!==prior.sha256)throw Error(retry);
    let restored:RunnerTrial|undefined;
    if(stamp){
      if(!library?.runners)throw Error(redoRunner);
      restored=await restoreRunner(snapshot,library.runners,stamp,response(history,stamp.callId,'assess_runner'));
    }
    let basis:BaseTrial|undefined=restored;
    if(joined){
      if(!library?.joints)throw Error(redoJoints);
      const file=await makeJointTrial(snapshot,restored,library.joints,getJoints(),joined.callId);
      // В старой сборке контрольной суммы пары ещё не было. Сверяем
      // результат переноса всех стыков с записанным хешем промежуточного B3D.
      if(file.sha256!==joined.sha256||file.joints.axes!==joined.joints.axes||
        file.joints.owners!==joined.joints.owners)throw Error(retry);
      basis=file;
    }
    if(surface){
      if(!library?.hardware)throw Error(redoSurface);
      const file=await makeHardwareTrial(snapshot,library.hardware,getHardware(),surface.callId,basis);
      if(file.sha256!==surface.sha256)throw Error(retry);
    }
    return {runner:restored,basis};
  }
  async function previous(snapshot:Snapshot){
    if(prior?.revisionId!==snapshot.id)throw Error(stamp?redoRunner:joined?redoJoints:retry);
    try{return await restore(snapshot);}
    catch{throw Error(retry+' '+(stamp?redoRunner:'')+' '+(joined?redoJoints:''));}
  }
  async function forJoints(snapshot:Snapshot,omit:readonly Layer[]){
    if(omit.includes('runners')||!wanted.has('runners'))return {};
    if(started.has('runners')){
      if(!runner||runner.revisionId!==snapshot.id)throw Error(redoRunner);
      return {file:runner,restored:false};
    }
    const original=await previous(snapshot);
    if(!original.runner)throw Error(redoRunner);
    return {file:original.runner,restored:true};
  }
  async function forHardware(snapshot:Snapshot,omit:readonly Layer[],replacing:boolean){
    const keepJoint=!omit.includes('joints')&&wanted.has('joints');
    const keepRunner=!omit.includes('runners')&&wanted.has('runners');
    if(keepJoint&&started.has('joints')){
      if(!joint||joint.revisionId!==snapshot.id||!!joint.runner!==keepRunner)throw Error(redoJoints);
      return {file:joint,restored:false};
    }
    if(keepRunner&&started.has('runners')){
      if(keepJoint)throw Error(redoJoints);
      if(!runner||runner.revisionId!==snapshot.id)throw Error(redoRunner);
      return {file:runner,restored:false};
    }
    if(!keepJoint&&!keepRunner){
      if(!replacing&&surface&&activeSurface===surface&&prior?.revisionId===snapshot.id)
        await previous(snapshot);
      return {};
    }
    const original=await previous(snapshot);
    if(keepJoint&&!!stamp!==keepRunner)throw Error(redoJoints);
    const file=keepJoint?original.basis:original.runner;
    if(!file)throw Error(retry);
    return {file,restored:true};
  }
  function forFinish(current:Snapshot) {
    if(!wanted.size&&!selected)return;
    if(!publish||accessState==='pending'||!selected||selected.revisionId!==current.id)
      throw Error('Монтаж ещё не подтверждён для этой редакции. Завершите установку перед переносом отделки.');
    return selected;
  }
  function installationSource(snapshot:Snapshot){
    if(!confirmed||confirmed.revisionId!==snapshot.id)return;
    verifyTrial(confirmed,snapshot);
    if(hash(snapshot.artifact.b3d)!==confirmed.sourceSha)throw Error(retry);
    return confirmed;
  }
  function replan(){
    // Прежние назначения нужны для запросов update. Их файл нельзя выдать
    // за монтаж на новой геометрии, а измерения нужно выполнить заново.
    selected=measured=runner=joint=undefined;
    accessState='pending';
    started.clear();
    publish?.(undefined);
  }
  function adopt(file:TrialFile,records:Message[]){
    confirmed=prior=selected=file;
    history=records;
    ({surface,joined,stamp}=layersOf(file));
    activeSurface=surface;
    measured=runner=joint=undefined;
    started.clear();
    syncLayers();
    accessState='ready';
    publish?.(file);
  }
  return {
    begin,forJoints,forHardware,getJoints,getHardware,clearHardware,access,preview,forFinish,adopt,replan,
    installationSource,get hasPlan(){return !!confirmed;},
    panels:(snapshot?:Snapshot)=>readPanels(snapshot,selected,accessState),
    installation:(snapshot?:Snapshot)=>installationReport(snapshot,selected,library?.hardware),
    onDrop:(layer:Layer,handler:()=>void)=>{dropHandlers.set(layer,handler);},
    get hasJoints(){return !!joined;},
    get hasHardware(){return !!surface;},
    summary:(snapshot?:Snapshot)=>{
      const active=started.has('runners')?runner:wanted.has('runners')?stamp:undefined;
      // Список прежних назначений может относиться к другому варианту.
      // Данные о связях всегда берём из текущей проверенной сборки.
      const current=snapshot&&selected?.revisionId===snapshot.id?readPanels(snapshot,selected,accessState).summary:undefined;
      const check=current?.connections?{state:current.state,sha256:current.sha256,connections:current.connections,drilling:current.drilling}:undefined;
      return {revisionId:selected?.revisionId??prior?.revisionId,layers:[...wanted],article:active?.article,
        maker:active?.maker,...(check&&{check})};
    },
    runners:(file:RunnerTrial,omit:Layer[])=>{runner=file;return finish('runners',file,omit);},
    joints:(file:JointTrial,omit:Layer[])=>{joint=file;return finish('joints',file,omit);},
    hardware:(file:HardwareTrial,omit:Layer[])=>{
      activeSurface=file;
      finish('hardware',file,omit);
    },
  };
}
export type MountMemory=ReturnType<typeof mountMemory>;
