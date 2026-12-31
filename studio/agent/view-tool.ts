import type {AgentTool} from '@earendil-works/pi-agent-core';
import {arr,num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {partMotion} from '../../packages/web-model/src/glb-artifact.js';
import type {Scene} from '../../packages/web-model/src/spec.js';
import type {TrialFile} from './archive.js';
import type {MountMemory} from './mount-memory.js';
import type {renderView} from './render.js';
import type {Snapshot,Workspace} from './workspace.js';
import {measuredSizes} from '../kernel/dimensions.js';
import type {ScreenViews} from './screen-views.js';

const fraction=num({minimum:0,maximum:1});
const parameters=obj({
  view:oneOf(['front','top','corner','side','below'] as const),
  source:opt(oneOf(['assembly','sketch','calculation'] as const)),
  sha256:opt(str({description:'Для сверки с ранее осмотренным B3D'})),
  open:opt(fraction),
  motions:opt(arr(obj({id:str(),open:fraction}))),
});

function assembly(file:TrialFile){
  // Та же поставка, что в /runners/preview. Координаты сохраняем
  // в системе БАЗИСа до самой проекции, включая позы промежуточных звеньев.
  try{
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(file.b3d,'assembly.b3d');
    // Для запроса только размеров формировать GLB не требуется.
    let bytes:ReturnType<typeof makeGlb>|undefined;
    return {scene,get glb(){return bytes??=makeGlb(scene,undefined,nativeMeshes);},sha256:file.sha256};
  }catch{
    throw Error('Не удалось показать выбранный B3D. Для просмотра эскиза запросите source=sketch.');
  }
}

function pose(scene:Scene,open:number,overrides:readonly {id:string;open:number}[]){
  const channels=scene.motions??[];
  const values=new Map(channels.map(m=>[m.id,open]));
  const chosen=new Set<string>();
  const valid=(n:number)=>Number.isFinite(n)&&n>=0&&n<=1;
  if(!valid(open))throw Error('Доля открытия должна быть от 0 до 1.');
  for(const item of overrides){
    if(!values.has(item.id)||chosen.has(item.id)||!valid(item.open))
      throw Error('Проверьте ID и долю открытия каждого механизма в текущем виде.');
    values.set(item.id,item.open);
    chosen.add(item.id);
  }
  const motion=partMotion(scene,values);
  const motions=channels.map(({id,kind,label})=>({id,kind,label,open:values.get(id)}));
  return {motion,motions};
}

/** Одна проверенная сцена для измерений и показа. Позу применяем только к изображению. */
export function viewTools(space:Workspace,memory:MountMemory,render:typeof renderView,screens?:ScreenViews){
  let cache:ReturnType<typeof assembly>|undefined;
  function select(current:Snapshot,source?:'assembly'|'sketch'|'calculation',sha256?:string){
    const shown=screens?.latest;
    const retained=source==='sketch'?undefined:source==='calculation'?memory.preview(current):memory.display(current);
    if(source==='calculation'&&!retained)throw Error('Для этой редакции нет текущего результата монтажа.');
    const useSketch=source===undefined&&shown?.source==='sketch'&&shown.revisionId===current.id&&
      shown.sha256===current.artifact.hashes.b3d&&retained?.state==='saved';
    const selected=useSketch?undefined:retained;
    if(source==='assembly'&&!selected)throw Error('В текущей редакции пока нет выбранной монтажной сборки.');
    const file=selected?.file;
    const hash=file?.sha256??current.artifact.hashes.b3d;
    if(sha256!==undefined&&hash!==sha256)throw Error('Файл изменился. Уточните редакцию перед сравнением.');
    // Выбор и целостность файла проверяются и при повторном обращении к кэшу.
    if(file&&cache?.sha256!==hash)cache=assembly(file);
    const artifact=file?cache!:current.artifact;
    const facts={revisionId:current.id,sha256:hash,source:file?'assembly':'sketch',
      state:selected?.state??'sketch',closedSizeMm:artifact.scene?.bounds?measuredSizes(artifact.scene):undefined};
    return {shown,selected,file,hash,artifact,facts};
  }
  const show:AgentTool<typeof parameters>={name:'render_view',label:'Просмотр модели',parameters,replay:'safe',
    description:'Посмотреть текущий вариант. По умолчанию показанный пользователю вариант. По запросу source=calculation можно отдельно проверить внутренний промежуточный монтаж. Он может ещё не быть виден пользователю. source=assembly требует сборку, sketch показывает эскиз отдельно. Ракурсы front, top, corner, side, below (снизу). open от 0 до 1 для всех движений сразу, по умолчанию раскрытие с экрана или 0. Для отдельных механизмов передай motions с id из предыдущего вида и долей open.',
    execute:async(_id,{view,source,open,motions,sha256},signal)=>{
      signal?.throwIfAborted();
      const current=space.current;
      if(!current)throw Error('Сначала постройте модель.');
      const {shown,selected,file,hash,artifact:{scene,glb},facts}=select(current,source,sha256);
      // Открывание с экрана относится только к этому файлу. У нового
      // варианта даже на той же редакции может быть другая кинематика.
      const screenPose=shown?.revisionId===current.id&&shown.sha256===hash&&
        (shown.source==='working'||shown.source===(file?'assembly':'sketch'))&&open===undefined&&motions===undefined
        ?shown.frame?.motions:undefined;
      const position=pose(scene,open??0,motions??screenPose??[]);
      signal?.throwIfAborted();
      let data:Buffer;
      try{
        data=await render(glb,view,signal,{nativeX:!!file,motion:position.motion});
      }catch{
        signal?.throwIfAborted();
        throw Error('Не удалось получить изображение выбранной редакции.');
      }
      signal?.throwIfAborted();
      const meshes=scene.previewParts?.length??0;
      const info={...facts,view,motions:position.motions,
        ...(source==='calculation'&&{calculation:true}),
        parts:scene.panels.length+(scene.solids?.length??0)+meshes,meshes,
        unresolvedFasteners:scene.unresolvedB3dFasteners??0,
        estimatedMaterials:scene.materials.some(m=>m.appearanceEstimate),
        estimatedMotionIds:scene.estimatedMotionIds,
        note:selected?.state==='pending'?'Это промежуточный монтаж. Заверши сборку и проверь конечный файл.':
          !file?'Эскиз без монтажных назначений. Для проверки крепежа выбери сборку.':undefined};
      return {content:[{type:'text',text:JSON.stringify(info)},
        {type:'image',data:data.toString('base64'),mimeType:'image/png'}],details:undefined};
    },
  };
  return {show,select,shownSizes:(current?:Snapshot)=>current?select(current).facts:undefined};
}
