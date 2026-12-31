import {createHash} from 'node:crypto';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {rectangle} from '../../packages/web-model/src/contours.js';
import {loadHardwareCatalog} from '../../studio/library/hardware-catalog.js';
import type {Library} from '../../studio/library/tools.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {exporter} from './studio-mount-fixture.js';
import {throughDefinition,throughProfile} from './studio-through-fixture.js';

export const throughSites=[
  {id:'sample-separate-2',key:'grip',panel:'face',side:'front' as const,vMm:40},
  {id:'sample-body-2',key:'other',panel:'face',side:'front' as const,vMm:-40},
];

export async function throughLibrary(dir:string,approved=true){
  const folder=await mkdtemp(join(dir,'cross-pins-'));
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const items=[];
  for(const mode of ['separate','body'] as const){
    const data=throughDefinition(mode),id=data.id,file=id+'.json';
    const raw=JSON.stringify(data);
    const needs=mode==='separate'?[{title:'Проверить поставку М4×22',count:2,...(approved&&{referenceOnly:true as const})}]:[];
    const installation={datum:'Пласть',needs:[...needs,{title:'Проверить прилегание'}],
      ...(approved&&{through:throughProfile(mode)})};
    items.push({id,file,bytes:Buffer.byteLength(raw),sha256:hash(raw),installation});
    await writeFile(join(folder,file),raw,{mode:0o600});
  }
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,items});
  await writeFile(join(folder,'index.json'),index,{mode:0o600});
  return {snapshot:{data:{}},hardware:await loadHardwareCatalog(folder,hash(index))} as unknown as Library;
}

export async function throughPanel(thickness:number,id='a',parentId:string|null=null):Promise<Snapshot>{
  const scene:KernelScene={name:'Модуль',units:'mm',modules:[{id:'m',name:'Образец'}],
    materials:[{id:'board',name:'Плита',color:'#88AAA0'}],panels:[
      {id:'face',moduleId:'m',name:'Фасад',materialId:'board',plane:'xy',min:[0,0,0],max:[400,240,thickness],
        groupId:'g',holes:[],edges:[],contours:[rectangle(400,240)]}],
    groups:[{moduleId:'m',id:'g',name:'Выдвижение',linearMotion:{origin:[0,0,0],delta:[0,0,-200]}}],
    explicitGroupFrames:true};
  return {id,parentId,program:{source:'пример',params:{}},
    result:{scene,status:'calculated',info:{partCount:1},proof:{
      protocol:1,runtime:'vm',image:'demo',inputHash:'in',sceneHash:'shape',elapsedMs:1}},
    artifact:await deliverArtifact(scene,exporter)};
}
