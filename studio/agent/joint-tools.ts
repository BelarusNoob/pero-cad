import {createHash} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {z} from 'zod';
import {arr,int,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {readJointKit,type JointCatalog} from '../library/joint-catalog.js';
import {installStudioJoints,StudioJointError,type StudioJointPlacement} from '../kernel/joint-native.js';
import {auditBoring} from '../kernel/boring-audit.js';
import {reviewJointAccess} from '../kernel/joint-access.js';
import {explainAccess} from '../kernel/access-details.js';
import {explicitRotation} from '../kernel/explicit-rotation.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {MountMemory} from './mount-memory.js';
import {panelReader} from './panel-tools.js';
import type {JointTrial,RunnerTrial,TrialFile} from './archive.js';
import type {Workspace,Snapshot} from './workspace.js';
import {geometryFor} from './geometry.js';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
export function trialAccess(file:TrialFile,snapshot:Snapshot){
  return {access:explainAccess(reviewJointAccess(file.b3d),snapshot),accessSha256:file.sha256};
}

const response=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:undefined});
const choices=['x+','x-','y+','y-','z+','z-','n+','n-'] as const;
const coord=['x','y','z'] as const;
type Part=Snapshot['artifact']['readback']['parts'][number];
function normal(part:Part){
  return coord.find((_,i)=>Math.abs(Math.abs(part.worldMatrixColumnMajor[i+8])-1)<1e-8);
}

// Возможные стыки берём из реальной площади контакта. Схему, положение чашек
// и перечень соединяемых деталей выбирает проектировщик.
export function jointOptions(snapshot:Snapshot,catalog:JointCatalog){
  const {readback}=snapshot.artifact;
  const byId=new Map(readback.parts.map(p=>[p.id,p]));
  const movement=new Map([...readback.slides,...readback.rotations].flatMap(m=>m.movingIds.map(id=>[id,m.id] as const)));
  const contacts=geometryFor(snapshot.artifact).contacts;
  return (contacts?.pairs??[]).flatMap(({partIds:[a,b],axis})=>{
    if(movement.get(a)!==movement.get(b))return [];
    const pa=byId.get(a),pb=byId.get(b);
    if(!pa||!pb||pa.turned||pb.turned||pa.bend||pb.bend)return [];
    const [face,edge]=normal(pa)===axis?[pa,pb]:[pb,pa];
    const y=normal(edge);
    if(normal(face)!==axis||!y||y===axis)return [];
    const along=coord.findIndex(c=>c!==axis&&c!==y);
    const span=Math.min(face.bounds.max[along],edge.bounds.max[along])-Math.max(face.bounds.min[along],edge.bounds.min[along]);
    const compatible=catalog.templates.filter(t=>face.thickness!==null&&edge.thickness!==null&&
      Math.abs(t.faceMm-face.thickness)<=1e-6&&Math.abs(t.edgeMm-edge.thickness)<=1e-6).map(t=>t.id);
    return [{face:face.id,edge:edge.id,cupAxis:y,spanMm:Math.round(span*1e6)/1e6,byThickness:compatible}];
  });
}

export async function makeJointTrial(snapshot:Snapshot,runner:RunnerTrial|undefined,catalog:JointCatalog,
  placements:StudioJointPlacement[],callId:string):Promise<JointTrial>{
  const {artifact}=snapshot;
  if(!('nativeOrientation' in artifact)||artifact.nativeOrientation!=='front-x-left-v1'||
    sha(artifact.b3d)!==artifact.hashes.b3d||!placements.length)throw Error();
  if(runner&&(runner.revisionId!==snapshot.id||runner.sourceSha!==artifact.hashes.b3d||sha(runner.b3d)!==runner.sha256))
    throw Error();
  const base=runner?.b3d??(artifact.readback.rotations.length?explicitRotation(artifact.b3d):artifact.b3d);
  const kit=await readJointKit(catalog);
  const {b3d,owners,axes,targets}=installStudioJoints({base,kit,placements});
  const audit=auditBoring(b3d);
  if(audit.coverage!=='checked'||audit.matched!==axes+(runner?.runnerAxes??0)||targets.size!==owners||
      audit.owners!==owners+(runner?.runnerOwners??runner?.runnerAxes??0))throw Error();
  let measured=0;
  for(const h of audit.holes){
    const panels=targets.get(h.ownerId);
    if(!panels)continue;
    if(h.status!=='matched'||panels[h.holeIndex]!==h.sourceId)throw Error();
    measured++;
  }
  if(measured!==axes)throw Error();
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Проверка крепежа');
  if(scene.unresolvedB3dFasteners!==owners||scene.estimatedMotionIds?.length||scene.importWarnings?.length||
    nativeMeshes.length!==(runner?.meshes??0)||(scene.motions?.length??0)!==artifact.readback.slides.length+artifact.readback.rotations.length||
    scene.panels.length+(scene.solids?.length??0)!==artifact.readback.parts.length)throw Error();
  const stamp=runner&&{callId:runner.callId,maker:runner.maker,article:runner.article,
    drawerKeys:runner.drawerKeys,sha256:runner.sha256,meshes:runner.meshes,runnerAxes:runner.runnerAxes,runnerOwners:runner.runnerOwners,notes:runner.notes};
  return {callId,revisionId:snapshot.id,sourceSha:artifact.hashes.b3d,runner:stamp,
    joints:{owners,axes,connections:placements.length},sha256:sha(b3d),b3d};
}

type Selection=StudioJointPlacement&{layout?:'keep'|'reset'};
const placed=z.array(z.object({face:z.string(),edge:z.string(),scheme:z.string(),cup:z.enum(choices),
  anchorCup:z.enum(choices).optional(),layout:z.enum(['keep','reset']).optional()}));
export function inheritJointLayout(entries:readonly Selection[],prior:readonly StudioJointPlacement[]){
  const key=(p:StudioJointPlacement)=>JSON.stringify([p.face,p.edge,p.scheme]);
  const anchors=new Map(prior.map(p=>[key(p),p.anchorCup??p.cup]));
  return entries.map(({face,edge,scheme,cup,layout})=>({face,edge,scheme,cup,
    anchorCup:layout==='reset'?cup:anchors.get(key({face,edge,scheme,cup}))??cup}));
}

// Идентичность стыка определяет пара деталей, а не артикул или позиция в списке.
export function updateJointLayout(changes:readonly Selection[],previous:readonly StudioJointPlacement[]){
  if(!previous.length)throw Error('Для этой редакции нет прежней раскладки. Передайте все стыки в режиме replace.');
  const key=(p:StudioJointPlacement)=>JSON.stringify([p.face,p.edge]);
  const positions=new Map(previous.map((p,i)=>[key(p),i]));
  if(positions.size!==previous.length)throw Error('В раскладке есть неоднозначные стыки. Передайте полный список.');
  const result=[...previous];
  for(const p of inheritJointLayout(changes,previous)){
    const index=positions.get(key(p));
    if(index===undefined)throw Error('Укажите прежний стык один раз или передайте весь список в режиме replace.');
    result[index]=p;
    positions.delete(key(p));
  }
  return result;
}

export function storedLayout(stamp:Omit<JointTrial,'b3d'>,raw:unknown):StudioJointPlacement[]{
  const {revisionId,joints,runner,sha256}=stamp;
  const data=z.object({
    revisionId:z.literal(revisionId),created:z.literal(true),releaseAllowed:z.literal(false),
    sha256:z.literal(sha256),connections:z.literal(joints.connections),owners:z.literal(joints.owners),
    axes:z.literal(joints.axes),layout:placed.length(joints.connections),
    runnerCallId:z.literal(runner?.callId??null),runnerAxes:z.literal(runner?.runnerAxes??0),
  }).parse(raw);
  return data.layout;
}

function previousLayout(history:readonly Message[],revision?:string):StudioJointPlacement[]{
  if(!revision)return [];
  const calls=new Map<string,unknown>();
  let prior:StudioJointPlacement[]=[];
  for(const entry of history){
    if(entry.role==='assistant'){
      for(const block of entry.content)if(block.type==='toolCall'&&block.name==='join_panels')
        calls.set(block.id,calls.has(block.id)?undefined:block.arguments?.placements);
    }
    if(entry.role!=='toolResult'||entry.toolName!=='join_panels'||entry.isError!==false||entry.content[0]?.type!=='text')continue;
    try{
      const data=JSON.parse(entry.content[0].text);
      if(data?.created!==true||data.revisionId!==revision||!calls.get(entry.toolCallId))continue;
      const parsed=placed.safeParse(data.layout??calls.get(entry.toolCallId));
      if(parsed.success&&parsed.data.length===data.connections)
        prior=data.layout?parsed.data:inheritJointLayout(parsed.data,prior);
    }catch{continue;}
  }
  return prior;
}

export function jointTools(space:Workspace,catalog:JointCatalog,currentRunner:()=>RunnerTrial|undefined,
  publish?:(trial:JointTrial|undefined)=>void,history:readonly Message[]=[],memory?:MountMemory){
  let previous:StudioJointPlacement[]|undefined;
  memory?.onDrop('joints',()=>{previous=[];});
  const saved=()=>{
    if(previous)return previous;
    if(memory?.hasJoints){
      try{return memory.getJoints();}
      catch{throw Error('Не удалось прочитать прежние стыки. Передайте полную схему в режиме replace.');}
    }
    return memory?[]:previousLayout(history,space.current?.id);
  };
  const browse=obj({offset:opt(int({minimum:0})),limit:opt(int({minimum:1}))});
  const offer:AgentTool<typeof browse>={
    name:'joint_catalog',label:'Подбор крепежа PERO',replay:'safe',parameters:browse,
    description:'Сверить доступ к чашкам в текущем B3D и выбрать схему крепления. accessState=saved — выбранная выдача, ready — сборка этого хода, pending — промежуточный файл. В access сравни sourceId с edge и mateSourceId с face из previous. Без access проверка текущей сборки не подтверждена. A — панель с пластью, B — торцом к ней. X направлен от A в B, Y к стороне затяжки на B, Z = X × Y в БАЗИСе. Отступ по Z от начала, центра или конца стыка в мм.',
    execute:async(_id,{offset=0,limit=60})=>{
      try{await catalog.recheck();}catch{throw Error('Не удалось подтвердить каталог стяжек.');}
      const snapshot=space.current;
      const contacts=snapshot?jointOptions(snapshot,catalog):[];
      const templates=catalog.templates.map(({id,faceMm,edgeMm,cupOnPositiveY,hardware})=>({
        id,faceMm,edgeMm,cupOnPositiveY,hardware:hardware.map(h=>({
          name:h.name,article:h.article,offsets:h.placements.map(p=>[p.anchor,p.offsetMm]),
          bores:h.bores.map(b=>[b.panel,b.diameter,b.depth,b.drillMode]),
        })),
      }));
      return response({templates,previous:saved(),assembly:memory?.summary(snapshot),revision:snapshot?.id,
        ...memory?.access(snapshot),contacts:contacts.slice(offset,offset+limit),
        total:contacts.length,next:offset+limit<contacts.length?offset+limit:undefined,
        note:'Список стыков справочный. spanMm по габаритам, byThickness только по толщине. Отверстия в порядке панель, диаметр, глубина, режим (1 сквозное, 2 глухое). Нет геометрии головок. Учитывай материал, доступ инструмента, зацепы и кромки.'});
    },
  };
  const entry=obj({face:str({description:'ID панели A с пластью'}),edge:str({description:'ID панели B с торцом'}),
    scheme:str({description:'ID из joint_catalog'}),cup:oneOf([...choices]),
    layout:opt(oneOf(['keep','reset']))});
  const join=obj({mode:opt(oneOf(['replace','update'])),placements:arr(entry),
    omit:opt(arr(oneOf(['runners','hardware'] as const),{description:'Явно исключить направляющие или фурнитуру на панелях из новой выдачи.'}))});
  const install:AgentTool<typeof join>={
    name:'join_panels',label:'Монтаж крепежа и проверка отверстий',replay:'never',parameters:join,
    description:'Установить крепёж в копию B3D. По умолчанию replace — укажи все стыки. В update можно сменить scheme или cup только у нужных пар из previous. Остальные сохранятся. Для повторной установки всего прежнего списка используй update и пустой массив. cup — наружная нормаль пласти B для затяжки в осях программы, например y- для доступа снизу. Для наклонных панелей n+ по нативной нормали B, n- против неё. При смене стороны расположение вдоль стыка сохраняется, layout=reset только для новой раскладки. Прежние направляющие на той же редакции восстанавливаются автоматически. Проверь access даже при pending, затем заверши монтаж и сверь итоговый файл.',
    execute:async(callId,{placements,mode,omit=[]},signal)=>{
      if(memory)memory.begin('joints');
      else publish?.(undefined);
      if(!memory&&!publish)throw Error('В текущем режиме сборка недоступна.');
      const current=space.current;
      if(!current)throw Error('Сначала постройте изделие.');
      const layout=mode==='update'?updateJointLayout(placements,saved()):inheritJointLayout(placements,saved());
      const base=memory?await memory.forJoints(current,omit):{file:currentRunner(),restored:false};
      if(!layout.length)throw Error('Выберите хотя бы один стык.');
      signal?.throwIfAborted();
      try{
        const file=await makeJointTrial(current,base.file,catalog,layout,callId);
        signal?.throwIfAborted();
        const pending=memory?.joints(file,omit);
        if(!memory)publish?.(file);
        previous=layout;
        const diagnostics=memory?memory.access(current):{...trialAccess(file,current),accessState:'ready'};
        const {summary:panelSummary}=memory?memory.panels(current):panelReader()(current,file);

        return response({created:true,pending,...diagnostics,panelSummary,layout,releaseAllowed:false,revisionId:file.revisionId,sha256:file.sha256,...file.joints,
          installation:memory?.installation(current),
          runnerCallId:file.runner?.callId??null,runnerAxes:file.runner?.runnerAxes??0,
          runnerRestored:base.restored??false,runnerSha256:base.file?.sha256,
          note:pending?'Файл не опубликован. '+pending:'Один B3D с привязками осей. В access отдельная проверка доступа в закрытой модели. front — чашка может быть видна спереди. panel — соседняя панель, при distanceMm=0 устье перекрыто. profile — на оси инструмента фурнитура. Устрани внешние чашки и зажатые устья по возможности, можно передать только правки в режиме update, учитывай порядок монтажа. При смене ориентации выбирай доступ с внутренней стороны. Если доступа нет после установки направляющих или клипс, объясни, что затянуть раньше. Укажи оставшиеся ограничения. Это не полная проверка сборки. Не для цеха.'});
      }catch(error){
        signal?.throwIfAborted();
        if(error instanceof StudioJointError)throw Error(error.message);
        throw Error('Не удалось подтвердить установку и движение. Проверь выбор панелей, схемы и расположение отверстий. Файл со стяжками не создан.');
      }
    },
  };
  return [offer,install];
}
