import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Message,Model,Api} from '@earendil-works/pi-ai';
import {afterEach} from 'vitest';
import {loadHardwareCatalog,type HardwareDefinition,type HardwareInstallation} from '../../studio/library/hardware-catalog.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import {loadJointCatalog} from '../../studio/library/joint-catalog.js';
import {createDesigner} from '../../studio/agent/loop.js';
import type {TrialFile} from '../../studio/agent/archive.js';
import type {Workspace,Snapshot} from '../../studio/agent/workspace.js';
import type {Library} from '../../studio/library/tools.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {jointFixture} from './studio-joint-catalog-fixture.js';

export const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});
export const pulls=[{id:'one',key:'A',panel:'face',side:'front',uMm:-72,vMm:14,angleDeg:90},
  {id:'one',key:'B',panel:'face',side:'front',uMm:72,vMm:14}];
export const runner={article:'ED-25',action:'assemble',drawers:[drawer]};
export const joints={placements:[{scheme:'J42',face:'l',edge:'base',cup:'y+'}]};
export const model:Model<Api> = {id:'example',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};

export function turn(snapshot:Snapshot,library:Library,history:Message[]=[],priorTrial?:TrialFile){
  let trial:TrialFile|undefined;
  const cleared:string[]=[];
  const workspace={current:snapshot} as unknown as Workspace;
  const agent=createDesigner({workspace,library,history,priorTrial,onClearAssembly:id=>{cleared.push(id);},onTrial:v=>{trial=v;},provider:{model,
    streamFn:()=>{throw Error('Для переноса узлов нельзя обращаться к провайдеру.');}}});
  async function run(toolName:string,id:string,args:Record<string,unknown>){
    const tool=agent.state.tools!.find(t=>t.name===toolName)!;
    const r=await tool.execute(id,args as never);
    history.push({role:'toolResult',toolName,toolCallId:id,isError:false,timestamp:1,content:r.content});
    const first=r.content[0];
    if(first.type!=='text')throw Error('Нет результата.');
    return JSON.parse(first.text);
  }
  return {run,history,workspace,cleared,get file(){return trial;}};
}

export async function setup(installation:Readonly<Record<string,HardwareInstallation>>={},extraHandle=false,
  {buttonMesh}:{buttonMesh?:Buffer}={}){
  const root=await mkdtemp(join(tmpdir(),'mount-plan-'));
  temp.push(root);
  async function save(dir:string,name:string,data:unknown){
    const body=JSON.stringify(data);
    await writeFile(join(dir,name),body,{mode:0o600});
    return {sha256:sha(body),bytes:Buffer.byteLength(body)};
  }
  const hw=join(root,'hardware'),jk=join(root,'joints');
  await mkdir(hw,{mode:0o700});await mkdir(jk,{mode:0o700});
  const ids=extraHandle?['one','two','twin']:['one','two'];
  const defs:HardwareDefinition[]=ids.map((id,i)=>({
    id,maker:'Фабрика',article:'H-'+(i+1),title:'Ручка',notes:[],fit:{thicknessMm:18},
    parts:[{type:3001,anchor:'surface',bind:'host',targets:['host'],name:'Кнопка',origin:[0,0,0],rotation:[0,0,0,1],
      record:{Name:'Кнопка '+id,DatumMode:1,ParamOffset:0,MinX:-5,MinY:-5,MinZ:-18,MaxX:5,MaxY:5,MaxZ:5,
        ...(buttonMesh&&{TriData:buttonMesh.toString('base64'),Edges:Buffer.alloc(4).toString('base64'),RotTriIndex:1}),
        RotHoleIndex:buttonMesh?1:-1,RotEdgeIndex:buttonMesh?0:-1,
        Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2+i,Depth:18,DrillMode:1}]}}]}));
  defs.push({id:'rail',maker:'Механика',article:runner.article,title:'Профиль',notes:[],
    fit:{nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:160,supportThicknessMm:[18],facadeThicknessMm:18,
      facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:-12,meshMaxY:30,meshMinZ:-305,reservedAboveWallMm:3,facadeInsetMm:12,
      box:{bottom:'insetRear',depthMm:287,travelMm:261,wallMm:16,bottomMm:16,riseMm:10,gapMm:6}},
    parts:[{type:3001,anchor:'left',bind:'fixed',name:'Ось профиля',origin:[0,8,-35],rotation:[0,0,0,1],
      targets:['leftSupport','leftSupport'],record:{Name:'Две точки',DatumMode:1,ParamOffset:0,
        MinX:-8,MaxX:8,MinY:-3,MaxY:3,MinZ:-75,MaxZ:3,RotHoleIndex:-1,RotEdgeIndex:-1,
        Holes:[0,-72].map(Z=>({X:0,Y:0,Z,DirX:-1,DirY:0,DirZ:0,Radius:2,Depth:8,DrillMode:2}))}}]});
  const items=[];
  for(const d of defs)items.push({id:d.id,file:d.id+'.json',installation:installation[d.id],
    ...await save(hw,d.id+'.json',d)});
  const pin=await save(hw,'index.json',{kind:'pero-hardware',version:1,releaseAllowed:false,items});
  const hardware=await loadHardwareCatalog(hw,pin.sha256),runners=hardwareRunners(hardware);
  const kit=jointFixture();
  const index=await save(jk,'index.json',{kind:'pero-face-edge-joints-index',version:1,releaseAllowed:false,
    file:'joints.json',...await save(jk,'joints.json',kit),catalogEntries:kit.catalog.length,
    schemes:kit.schemes.map(({id,scheme:{mounts,...meta}})=>({id,...meta}))});
  const jointCatalog=await loadJointCatalog(jk,index.sha256);
  const library={snapshot:{data:{}},hardware,runners,joints:jointCatalog} as unknown as Library;
  const snapshot=await section(runners.templates[0],exporter);
  const first=turn(snapshot,library);
  await first.run('assess_runner','r',runner);
  await first.run('join_panels','j',joints);
  await first.run('mount_hardware','m',{placements:pulls});
  if(!first.file||!('hardware'in first.file))throw Error('Первая сборка не выдана.');
  return {root,library,snapshot,prior:first.file,history:first.history};
}
