import {createHash} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Message} from '@earendil-works/pi-ai';
import {arr,bool,int,num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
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
import type {MountMemory} from './mount-memory.js';
import {panelReader} from './panel-tools.js';
import {pivotPlanner} from './pivot-tool.js';
import {bearingPlanner,inspectBearings} from './bearing-tool.js';
import {adaptThrough,ThroughFitError} from '../kernel/through-fit.js';
import {throughNotes} from './through-mount.js';
import {bearingEdges,bearingNotes} from './bearing-report.js';
import {bearingPlacement} from '../kernel/bearing-placement.js';
import {hingeEdges,sides,request,pivotLimits,storedPlacements,type Placement,type Surface} from './hardware-request.js';
import {pivotPlacement} from '../kernel/pivot-placement.js';
import {verifyPivotClearance} from '../kernel/pivot-clearance.js';
import {installationReport} from './installation-report.js';
import {trialAccess} from './joint-tools.js';
import type {BaseTrial,HardwareTrial,MountItem} from './archive.js';
export {storedPlacements} from './hardware-request.js';

const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const result=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],details:undefined});
class PlacementError extends Error{}

// Выбор стороны задаётся относительно изделия, включая отражение X в нативном файле.
// Для наклонной панели доступны обе стороны относительно её собственной нормали.
export function mountingFace(center:Vec3,normal:Vec3,thickness:number,p:Surface):Frame{
  const side:Record<Surface['side'],Vec3>={front:[0,0,-1],back:[0,0,1],left:[1,0,0],right:[-1,0,0],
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
  const layout=readJointLayout(model,furnitureList!);
  const {panels}=layout;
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
    if(!card||'box'in card.fit)
      throw new PlacementError('У позиции '+p.key+' нужна карта установки из hardware_catalog. Для направляющих есть assess_runner.');
    const definition=cache.get(p.id)??await readHardware(catalog,p.id);
    cache.set(p.id,definition);
    const item={key:p.key,id:p.id,panel:p.panel,title:card.title,maker:card.maker,article:card.article,
      axes:card.axes,...(card.catalogParts&&{catalogParts:card.catalogParts})};
    if('pivot'in card.fit){
      if(!('support'in p))
        throw new PlacementError('У позиции '+p.key+' укажите panel, support, edge и fromTopMm по plan_pivot.');
      plan.push(pivotPlacement(layout,definition,p,plan.length));
      const {plateArticle}=card.fit.pivot;
      items.push({...item,pivot:{support:p.support,edge:p.edge,fromTopMm:p.fromTopMm,kinematicsProven:false,
        ...(plateArticle&&{plateArticle})}});
      continue;
    }
    if('support'in p)
      throw new PlacementError('У позиции '+p.key+' нужна сторона панели side или опирание bearing.');
    const thickness=Number(nativeValue(part.node,'Thick'));
    const profile=card.installation?.through;
    if(!Number.isFinite(thickness)||!profile&&Math.abs(card.fit.thicknessMm-thickness)>1e-6)
      throw new PlacementError('У позиции '+p.key+' фактически '+thickness+' мм. Образец проверен на '+card.fit.thicknessMm+' мм.');
    if('bearing'in p){
      const profile=card.installation?.bearing;
      if(!profile)throw new PlacementError('Для позиции '+p.key+' нет профиля опирания в hardware_catalog.');
      const surface=bearingPlacement(layout,p.panel,profile,p.bearing,plan.length);
      plan.push({definition,bindings:{host:p.panel},anchors:{surface}});
      items.push({...item,bearing:p.bearing});
      continue;
    }
    const center=source.bounds.min.map((v,k)=>(v+source.bounds.max[k])/2) as Vec3;
    center[0]=mirror-center[0];
    const surface=mountingFace(center,vector(part.world.rotation,[0,0,1]),thickness,p);
    if(!profile&&p.screwVariant!==undefined)
      throw new PlacementError('Выберите вариант винта только у установки с подтверждённым сквозным каналом.');
    const fit=profile?adaptThrough(definition,profile,thickness,p.screwVariant):undefined;
    plan.push({definition:fit?.definition??definition,bindings:{host:p.panel},anchors:{surface}});
    items.push(fit?.through?{...item,through:fit.through,...(fit.catalogParts&&{catalogParts:fit.catalogParts})}:item);
  }
  const {b3d,meshes,axes,installations}=installHardware(base,plan);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Установка');
  const previous=parent&&('joints'in parent?parent.runner:parent);
  if(nativeMeshes.length!==meshes+(previous?.meshes??0)||scene.panels.length!==panels.size||
    scene.estimatedMotionIds?.length||scene.importWarnings?.length||
    (scene.motions?.length??0)!==artifact.readback.slides.length+artifact.readback.rotations.length)throw Error();
  for(const [index,groups] of installations.entries()){
    const item=items[index];
    const main=panels.get(item.panel)!;
    const fixed=item.pivot?panels.get(item.pivot.support):undefined;
    // У петли монтажная планка остаётся на опоре. Чашка движется вместе
    // с фасадом. Привязка проверяется для каждой ветви именно выданного B3D.
    const hostId=(p:typeof main)=>nativeValue((p.motion??p.module).node,'ID');
    const hosts=new Map([main,...(fixed?[fixed]:[])].map(p=>[hostId(p),p]));
    if(groups.length!==hosts.size||new Set(groups.map(g=>g.host)).size!==hosts.size)throw Error();
    for(const g of groups){
      const target=hosts.get(g.host);
      if(!target)throw Error();
      const members=(id:number)=>scene.motions?.filter(m=>m.tracks.some(t=>t.partIds.includes('b3d-'+id)))??[];
      const motions=members(target.uid);
      if(motions.length!==Number(!!target.motion))throw Error();
      for(const id of g.meshIds){
        const owned=members(id);
        if(owned.length!==motions.length||owned[0]!==motions[0])throw Error();
      }
    }
  }
  const pivots=installations.flatMap((groups,index)=>items[index].pivot?
    [{index,meshIds:groups.flatMap(g=>g.meshIds)}]:[]);
  const unverifiedPivotPairs=verifyPivotClearance(nativeMeshes,pivots);
  const basis=parent&&(({b3d:_,...stamp})=>stamp)(parent);
  const bearings=items.some(i=>i.bearing)?await inspectBearings(b3d,items,catalog):undefined;
  return {revisionId:snapshot.id,sourceSha:artifact.hashes.b3d,sha256:digest(b3d),callId,b3d,basis,
    ...(unverifiedPivotPairs?{unverifiedPivotPairs}:{}),...(bearings&&{bearings}),hardware:{items,axes}};
}

export function hardwareTools(space:Workspace,catalog:HardwareCatalog,basis:()=>BaseTrial|undefined,
  publish?:(trial:HardwareTrial|undefined)=>void,history:readonly Message[]=[],memory?:MountMemory){
  let previous:Placement[]|undefined;
  memory?.onDrop('hardware',()=>{previous=[];});
  const saved=()=>{
    if(previous)return previous;
    if(memory?.hasHardware){
      try{return memory.getHardware();}
      catch{throw new PlacementError('Не удалось прочитать прежние установки. Укажите полный список через mode=replace.');}
    }
    return memory?[]:priorSettings(history,space.current?.id);
  };
  const browse=obj({offset:opt(int({minimum:0})),limit:opt(int({minimum:1}))});
  const list:AgentTool<typeof browse>={
    name:'hardware_catalog',label:'Библиотека фурнитуры',parameters:browse,replay:'safe',
    description:'Действующие карточки, установочные базы, размеры в мм и прежние назначения. appearances описывает покрытия, estimated означает приблизительный цвет. У uncoloredMeshes нет явного покрытия. В previous исходный id сохраняется, supersededBy указывает актуальное исполнение. Для явного обновления передай в mount_hardware прежний key и новый id. При installation.measurable можно осмотреть установленную пару через inspect_runner_mounts. В карточке installation.datum задаёт базу установки. В отчёте installation.rows потребность needs уже суммарная. candidates — позиции на той же панели, совпадение не доказывает посадку. При ambiguous принадлежность спорна. У installation.through канал следует за фактической толщиной плиты. referenceOnly относится к толщине исходного образца. Винты на замену можно предложить только после расчёта выхода. У installation.bearing рабочая поверхность опоры отличается от габарита. Для съёмной плиты используй plan_support. В fit.pivot даны положения двух опор и демонстрационная ось. plan_pivot рассчитывает привязку. В catalogParts показан состав одного узла БАЗИСа. count — количество, axes — сверления на штуку, mesh — собственная геометрия. Сверяй исполнение и источник по notes. Не меняй выбранную фурнитуру без согласования.',
    execute:async(_id,{offset=0,limit=20})=>{
      try{await catalog.recheck();}catch{throw Error('Не удалось подтвердить библиотеку фурнитуры.');}
      const current=catalog.templates.filter(t=>!t.supersededBy);
      const items=current.slice(offset,offset+limit).map(t=>{
        const {installation,...info}=t;
        const operation='box'in t.fit?'assess_runner':'mount_hardware';
        if(!installation)return {...info,operation};
        // Локальные оси и номера тел принадлежат конкретному файлу
        // справочника. Для агента выдаём замеры уже установленной пары.
        const {rails,clips,...publicData}=installation;
        const measurable=rails||clips?{clips:!!clips,rails:!!rails}:undefined;
        return {...info,operation,installation:{...publicData,measurable}};
      });
      const replacements=new Map(catalog.templates.map(t=>[t.id,t.supersededBy]));
      // Подсказка не входит в сохранённую схему. Пересборка без явного выбора
      // нового ID продолжает читать исходный паспорт из архива.
      const previous=saved().map(p=>{
        const supersededBy=replacements.get(p.id);
        return supersededBy?{...p,supersededBy}:p;
      });
      return result({items,previous,assembly:memory?.summary(space.current),installation:memory?.installation(space.current),total:current.length,
        next:offset+items.length<current.length?offset+items.length:undefined});
    },
  };
  const entry=obj({key:str({description:'Устойчивое имя установки, например pull1'}),id:opt(str({description:'ID из hardware_catalog'})),
    panel:opt(str({description:'ID панели или распашного фасада'})),
    support:opt(str({description:'У поворотного узла ID неподвижной опоры'})),
    edge:opt(oneOf([...hingeEdges])),fromTopMm:opt(num({description:'От верха фасада до оси чашки'})),
    screwVariant:opt(str({description:'ID предлагаемого отдельного винта из installation.through.screw.variants'})),
    clearScrew:opt(bool({description:'Снять прежний выбор винта, сохранив саму установку.'})),
    bearing:opt(obj({panel:str({description:'Панель, лежащая на опоре'}),edge:oneOf([...bearingEdges]),
      offsetMm:num({description:'Отступ от края поддерживаемой плиты до оси крепления'})})),
    side:opt(oneOf([...sides])),uMm:opt(num()),vMm:opt(num()),angleDeg:opt(num())});
  const params=obj({mode:opt(oneOf(['replace','update'])),placements:arr(entry),
    remove:opt(arr(str(),{description:'Ключи снимаемых установок. В update сохраняются все остальные.'})),
    omit:opt(arr(oneOf(['runners','joints'] as const),{description:'Явно отказаться от указанных частей прежней сборки.'}))});
  const attach:AgentTool<typeof params>={
    name:'mount_hardware',label:'Установка фурнитуры на панели',parameters:params,replay:'never',
    description:'Установить компоненты на пласти в общей копии B3D. Сверь access с учётом новой фурнитуры. При помехах выбери другую схему через joint_catalog и join_panels, затем повтори монтаж. Прежние стяжки и направляющие на этой редакции восстанавливаются автоматически. От центра габаритов панели uMm вправо и vMm вверх при взгляде на выбранную сторону, для горизонтальной панели vMm в глубину корпуса. Для опор с installation.bearing вызывай plan_support и привязывай опоры к плите через bearing вместо side,uMm,vMm. panel — стойка, bearing.panel — лежащая на ней плита, bearing.edge — её передний или задний край для боковин, bearing.offsetMm — отступ до оси. Для сквозного монтажа при новой толщине винт по умолчанию не выбран. Если в through.candidates есть подходящий, передай key и screwVariant для предложения. Не выдавай за подтверждённую поставку. clearScrew снимает выбор. Поворот angleDeg против часовой стрелки. Ноль по умолчанию. Стороны n+/n- в осях нативной плиты. По умолчанию update сохраняет другие ключи и незаданные поля прежней установки. Чтобы заменить только артикул, достаточно key и id. Поверхностная установка требует key,id,panel,side. Для каждой петли с fit.pivot передай key,id, panel фасада, support стойки, edge (left/right спереди) и fromTopMm от верха до чашки. Один ключ на петлю, с ручкой можно вместе. Проверяй через plan_pivot. Траектория рычагов не подтверждена. Для снятия последней установки передай её ключ в remove, placements=[] и при необходимости omit. При pending заверши указанное действие. В replace список установок на пластях полностью заменяется. Прежние имитации удаляй из программы перед монтажом.',
    execute:async(callId,{placements,mode='update',remove=[],omit=[]},signal)=>{
      if(memory)memory.begin('hardware');
      else publish?.(undefined);
      if(!memory&&!publish)throw Error('В текущем режиме сборка недоступна.');
      const current=space.current;
      if(!current)throw Error('Постройте изделие перед установкой.');
      signal?.throwIfAborted();
      const keys=[...placements.map(p=>p.key),...remove];
      if(new Set(keys).size!==keys.length)throw Error('Повторяется ключ установки.');
      const selected=new Map((mode==='update'?saved():[]).map(p=>[p.key,p]));
      for(const key of remove)if(!selected.delete(key))throw Error('Неизвестный ключ снятия. Сверьте список в hardware_catalog.');
      for(const change of placements){
        const before=selected.get(change.key);
        // Переходы между ручной установкой и привязкой к опираемой
        // плите явные. Старые смещения не переопределяют новый способ.
        const newSite=before&&((change.bearing!==undefined&&'side'in before)||
          (change.side!==undefined&&'bearing'in before));
        const source=newSite&&before?{key:before.key,id:before.id,panel:before.panel}:before;
        const {clearScrew,...update}=change;
        if(clearScrew&&change.screwVariant!==undefined)
          throw Error('Для одного места выберите винт или снимите прежний выбор.');
        const incoming={...source,...update};
        if(clearScrew)delete incoming.screwVariant;
        const full=request.safeParse(incoming);
        if(!full.success)throw Error('Нужны key, id, panel и side для пласти, bearing для опоры или support, edge, fromTopMm для петли. Для замены используйте прежний key.');
        selected.set(change.key,full.data);
      }
      const effective=Array.from(selected.values());
      if(!effective.length){
        if(!memory||mode!=='update'||!remove.length)throw Error('Для снятия перечислите ключи установок в remove.');
        signal?.throwIfAborted();
        const pending=memory.clearHardware(current,omit);
        return result({created:false,cleared:!pending,pending,releaseAllowed:false,revisionId:current.id,
          placements:[],note:pending??'Вся фурнитура снята. Теперь доступен исходный эскиз, предыдущая сборка сохранена в истории.'});
      }
      const base=memory?await memory.forHardware(current,omit,mode==='replace'):{file:basis(),restored:false};
      try{
        signal?.throwIfAborted();
        const file=await makeHardwareTrial(current,catalog,effective,callId,base.file);
        signal?.throwIfAborted();
        if(memory)memory.hardware(file,omit);
        else publish?.(file);
        previous=effective;
        const diagnostics=memory?memory.access(current):{...trialAccess(file,current),accessState:'ready'};
        const {summary:panelSummary}=memory?memory.panels(current):panelReader()(current,file);
        const contents=file.hardware.items.flatMap(item=>item.catalogParts?
          [{key:item.key,id:item.id,panel:item.panel,catalogParts:item.catalogParts}]:[]);
        return result({created:true,releaseAllowed:false,revisionId:file.revisionId,sha256:file.sha256,...diagnostics,panelSummary,
          ...(contents.length&&{contents}),...pivotLimits(file),...bearingNotes(file),...throughNotes(file,catalog),
          installation:installationReport(current,file,catalog),
          restored:base.restored??false,baseSha256:base.file?.sha256,
          placements:effective,baseCall:file.basis?.callId??null,count:file.hardware.items.length,axes:file.hardware.axes,
          note:'Фурнитура включена в единый B3D. Подтверждены только записанные установки и привязка осей. Сверь доступ, пересечения с другими деталями, монтажные условия и недостающие операции. Не для цеха.'});
      }catch(error){
        signal?.throwIfAborted();
        if(error instanceof PlacementError||error instanceof ThroughFitError)throw error;
        if(error instanceof StudioJointError)
          throw Error('Установка '+(effective[error.index]?.key??(error.index+1))+'. '+error.message);
        throw Error('Не удалось подтвердить размещение, привязку отверстий или движение в B3D.');
      }
    },
  };
  return [list,attach,...(catalog.templates.some(t=>'pivot'in t.fit)?[pivotPlanner(space,catalog)]:[]),
    ...(catalog.templates.some(t=>t.installation?.bearing)?[bearingPlanner(space,catalog,memory)]:[])];
}
