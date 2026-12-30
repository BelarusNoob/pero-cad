import {createHash} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {arr,int,num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {Matrix4,Quaternion,Vector3} from 'three';
import {z} from 'zod';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import {readNativePreviewModel,nativeValue} from '../../packages/web-model/src/native-artifact.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {installHardware,type HardwarePlacement} from '../kernel/hardware-native.js';
import {readJointLayout,StudioJointError,vector} from '../kernel/joint-native-layout.js';
import {explicitRotation} from '../kernel/explicit-rotation.js';
import {readHardware,type HardwareCatalog} from '../library/hardware-catalog.js';
import type {Snapshot,Workspace} from './workspace.js';
import type {BaseTrial,HardwareTrial,MountItem} from './archive.js';

const sides=['front','back','left','right','top','bottom','n+','n-'] as const;
const request=z.object({key:z.string().min(1),id:z.string().min(1),panel:z.string().min(1),side:z.enum(sides),
  uMm:z.number().finite().optional(),vMm:z.number().finite().optional(),angleDeg:z.number().finite().optional()}).strict();
type Placement=z.infer<typeof request>;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const result=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],details:undefined});
class PlacementError extends Error{}

// Выбор стороны задаётся относительно изделия, включая отражение X в нативном файле.
// Для наклонной панели доступны обе стороны относительно её собственной нормали.
export function mountingFace(center:Vec3,normal:Vec3,thickness:number,p:Placement):Frame{
  const side:Record<Placement['side'],Vec3>={front:[0,0,-1],back:[0,0,1],left:[1,0,0],right:[-1,0,0],
    top:[0,1,0],bottom:[0,-1,0],'n+':normal,'n-':normal.map(t=>-t) as Vec3};
  const n=new Vector3(...normal).normalize();
  const alignment=n.dot(new Vector3(...side[p.side]));
  if(Math.abs(alignment)<1-1e-8)throw new PlacementError('Укажите сторону пласти плиты, а не её торец.');
  if(alignment<0)n.negate();
  const up=Math.abs(n.y)>1-1e-7?new Vector3(0,0,1):new Vector3(0,1,0);
  const x=up.cross(n).normalize(),y=n.clone().cross(x);
  const origin=new Vector3(...center).addScaledVector(n,thickness/2).addScaledVector(x,p.uMm??0).addScaledVector(y,p.vMm??0);
  const rotation=new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x,y,n));
  rotation.multiply(new Quaternion().setFromAxisAngle(new Vector3(0,0,1),(p.angleDeg??0)*Math.PI/180));
  return {origin:origin.toArray(),rotation:rotation.toArray()};
}

function priorSettings(history:readonly Message[],revision?:string):Placement[]{
  if(!revision)return [];
  for(const entry of [...history].reverse()){
    if(entry.role!=='toolResult'||entry.toolName!=='mount_hardware'||entry.isError!==false||entry.content[0]?.type!=='text')continue;
    try{
      const data=JSON.parse(entry.content[0].text);
      if(data?.revisionId!==revision||data.created!==true)continue;
      return z.array(request).parse(data.placements);
    }catch{continue;}
  }
  return [];
}

export async function makeHardwareTrial(snapshot:Snapshot,catalog:HardwareCatalog,placements:Placement[],callId:string,
  parent?:BaseTrial):Promise<HardwareTrial>{
  const {artifact}=snapshot;
  if(!('nativeOrientation'in artifact)||artifact.nativeOrientation!=='front-x-left-v1'||digest(artifact.b3d)!==artifact.hashes.b3d||
    parent&&(parent.sourceSha!==artifact.hashes.b3d||parent.revisionId!==snapshot.id||digest(parent.b3d)!==parent.sha256))
    throw new PlacementError('Изменилась редакция. Повторите подбор на текущем изделии.');
  const base=parent?.b3d??(artifact.readback.rotations.length?explicitRotation(artifact.b3d):artifact.b3d);
  const {model,furnitureList}=readNativePreviewModel(base);
  const {panels}=readJointLayout(model,furnitureList!);
  const originals=new Map(artifact.readback.parts.map(part=>[part.id,part]));
  const items:MountItem[]=[];
  const cache=new Map<string,Awaited<ReturnType<typeof readHardware>>>();
  const plan:HardwarePlacement[]=[];
  if(!placements.length||new Set(placements.map(p=>p.key)).size!==placements.length)
    throw new PlacementError('Каждому месту установки нужен собственный ключ.');
  const xs=artifact.readback.parts.flatMap(p=>[p.bounds.min[0],p.bounds.max[0]]);
  const mirror=Math.min(...xs)+Math.max(...xs);
  for(const p of placements){
    const part=panels.get(p.panel),source=originals.get(p.panel);
    if(!part||!source||source.bend||source.turned)
      throw new PlacementError('У позиции '+p.key+' не определена монтажная пласть. Выберите плоскую панель.');
    const card=catalog.templates.find(t=>t.id===p.id);
    if(!card||!('thicknessMm'in card.fit))
      throw new PlacementError('У позиции '+p.key+' нужен артикул с установкой на одну панель из hardware_catalog.');
    const thickness=Number(nativeValue(part.node,'Thick'));
    if(!Number.isFinite(thickness)||Math.abs(card.fit.thicknessMm-thickness)>1e-6)
      throw new PlacementError('У позиции '+p.key+' фактически '+thickness+' мм. Образец проверен на '+card.fit.thicknessMm+' мм.');
    const center=source.bounds.min.map((v,k)=>(v+source.bounds.max[k])/2) as Vec3;
    center[0]=mirror-center[0];
    const surface=mountingFace(center,vector(part.world.rotation,[0,0,1]),thickness,p);
    const definition=cache.get(p.id)??await readHardware(catalog,p.id);
    cache.set(p.id,definition);
    plan.push({definition,bindings:{host:p.panel},anchors:{surface}});
    items.push({key:p.key,id:p.id,panel:p.panel,title:card.title,maker:card.maker,article:card.article,axes:card.axes});
  }
  const {b3d,meshes,axes,installations}=installHardware(base,plan);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Установка');
  const previous=parent&&('joints'in parent?parent.runner:parent);
  if(nativeMeshes.length!==meshes+(previous?.meshes??0)||scene.panels.length!==panels.size||
    scene.estimatedMotionIds?.length||scene.importWarnings?.length||
    (scene.motions?.length??0)!==artifact.readback.slides.length+artifact.readback.rotations.length)throw Error();
  for(const [index,groups] of installations.entries()){
    const uid=panels.get(items[index].panel)!.uid;
    const owner=scene.motions?.find(m=>m.tracks.some(t=>t.partIds.includes('b3d-'+uid)));
    for(const id of groups.flatMap(g=>g.meshIds)){
      const members=scene.motions?.filter(m=>m.tracks.some(t=>t.partIds.includes('b3d-'+id)))??[];
      if(members.length!==Number(!!owner)||members[0]!==owner)throw Error();
    }
  }
  const basis=parent&&(({b3d:_,...stamp})=>stamp)(parent);
  return {revisionId:snapshot.id,sourceSha:artifact.hashes.b3d,sha256:digest(b3d),callId,b3d,basis,hardware:{items,axes}};
}

export function hardwareTools(space:Workspace,catalog:HardwareCatalog,basis:()=>BaseTrial|undefined,
  publish?:(trial:HardwareTrial|undefined)=>void,history:readonly Message[]=[]){
  let previous=priorSettings(history,space.current?.id);
  const browse=obj({offset:opt(int({minimum:0})),limit:opt(int({minimum:1}))});
  const list:AgentTool<typeof browse>={
    name:'hardware_catalog',label:'Библиотека фурнитуры',parameters:browse,replay:'safe',
    description:'Карточки изделий, установочные базы, габариты, отверстия и предыдущие назначения. Размеры в мм. Уточняй применимость каждого артикула, не заменяй выбранный пользователем без согласования.',
    execute:async(_id,{offset=0,limit=20})=>{
      try{await catalog.recheck();}catch{throw Error('Не удалось подтвердить библиотеку фурнитуры.');}
      const items=catalog.templates.slice(offset,offset+limit).map(t=>({...t,
        operation:'box'in t.fit?'assess_runner':'mount_hardware'}));
      return result({items,previous,total:catalog.templates.length,next:offset+items.length<catalog.templates.length?offset+items.length:undefined});
    },
  };
  const entry=obj({key:str({description:'Устойчивое имя установки, например pull1'}),id:str({description:'ID из hardware_catalog'}),
    panel:str({description:'ID панели'}),side:oneOf([...sides]),uMm:opt(num()),vMm:opt(num()),angleDeg:opt(num())});
  const params=obj({mode:opt(oneOf(['replace','update'])),placements:arr(entry)});
  const attach:AgentTool<typeof params>={
    name:'mount_hardware',label:'Установка фурнитуры на панели',parameters:params,replay:'never',
    description:'Установить компоненты на пласти в общей копии B3D. Вызывай последним, после сборки направляющих и стяжек в этом же ходе. От центра габаритов панели uMm вправо и vMm вверх при взгляде на выбранную сторону, для горизонтальной панели vMm в глубину корпуса. Поворот angleDeg против часовой стрелки. Ноль по умолчанию. Стороны n+/n- в осях нативной плиты. В update меняются указанные ключи предыдущей установки. В replace список полный. Прежние имитации удаляй из программы перед монтажом.',
    execute:async(callId,{placements,mode},signal)=>{
      publish?.(undefined);
      if(!publish)throw Error('В текущем режиме сборка недоступна.');
      const current=space.current;
      if(!current)throw Error('Постройте изделие перед установкой.');
      const changes=z.array(request).parse(placements);
      if(new Set(changes.map(p=>p.key)).size!==changes.length)throw Error('Повторяется ключ установки.');
      const saved=new Map((mode==='update'?previous:[]).map(p=>[p.key,p]));
      for(const entry of changes)saved.set(entry.key,entry);
      const effective=Array.from(saved.values());
      try{
        signal?.throwIfAborted();
        const file=await makeHardwareTrial(current,catalog,effective,callId,basis());
        signal?.throwIfAborted();
        publish(file);
        previous=effective;
        return result({created:true,releaseAllowed:false,revisionId:file.revisionId,sha256:file.sha256,
          placements:effective,baseCall:file.basis?.callId??null,count:file.hardware.items.length,axes:file.hardware.axes,
          note:'Скачать общий B3D с фурнитурой можно под этим ответом в «Сборка и присадка». Подтверждены только записанные установки и привязка осей. Сверь доступ, пересечения с другими деталями, монтажные условия и недостающие операции. Не для цеха.'});
      }catch(error){
        signal?.throwIfAborted();
        if(error instanceof PlacementError)throw error;
        if(error instanceof StudioJointError)
          throw Error('Установка '+(effective[error.index]?.key??(error.index+1))+'. '+error.message);
        throw Error('Не удалось подтвердить размещение, привязку отверстий или движение в B3D.');
      }
    },
  };
  return [list,attach];
}
