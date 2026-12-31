import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach} from 'vitest';
import {axes,rectangle} from '../../packages/web-model/src/contours.js';
import {loadHardwareCatalog} from '../../studio/library/hardware-catalog.js';
import type {Library} from '../../studio/library/tools.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {exporter} from './studio-mount-fixture.js';
import {bearingDefinition,bearingProfile} from './studio-bearing-fixture.js';

const folders:string[]=[];
afterEach(async()=>{for(const root of folders.splice(0))await rm(root,{force:true,recursive:true});});
export const pin=bearingDefinition();
export async function bearingLibrary(profile=true){
  const dir=await mkdtemp(join(tmpdir(),'mount-axis-'));
  folders.push(dir);
  const digest=(data:string)=>createHash('sha256').update(data).digest('hex');
  const data=JSON.stringify(pin),file=pin.id+'.json';
  const installation={datum:'Устойчивая база',needs:[{title:'Проверить нагрузку'}],...(profile&&{bearing:bearingProfile()})};
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
    items:[{id:pin.id,file,sha256:digest(data),bytes:Buffer.byteLength(data),installation}]});
  await writeFile(join(dir,file),data,{mode:0o600});
  await writeFile(join(dir,'index.json'),index,{mode:0o600});
  return {snapshot:{data:{}},hardware:await loadHardwareCatalog(dir,digest(index))} as unknown as Library;
}
export async function bearingBlock({front=30,bottom=341,depth=245,hostZ=20,width=480,id='source'}={}):Promise<Snapshot>{
  type Panel=KernelScene['panels'][number];
  function panel(id:string,plane:Panel['plane'],min:Panel['min'],max:Panel['max']):Panel{
    const [u,v]=axes[plane];
    return {id,moduleId:'m',name:id==='deck'?'Полка':'Опора',materialId:'board',plane,min,max,holes:[],edges:[],
      contours:[rectangle(max[u]-min[u],max[v]-min[v])]};
  }
  const scene:KernelScene={name:'Контрольный блок',units:'mm',modules:[{id:'m',name:'Секция'}],
    materials:[{id:'board',name:'Материал',color:'#abcdef'}],panels:[
      panel('l','yz',[0,0,hostZ],[18,700,282]),
      panel('r','yz',[width-18,0,hostZ],[width,700,282]),
      panel('deck','xz',[19,bottom,front],[width-19,bottom+18,front+depth])
    ]};
  return {id,parentId:id==='source'?null:'source',program:{source:'пример',params:{}},
    result:{scene,status:'calculated',info:{partCount:3},proof:{
      protocol:1,runtime:'vm',image:'demo',inputHash:'in',sceneHash:'shape',elapsedMs:1}},
    artifact:await deliverArtifact(scene,exporter)};
}
