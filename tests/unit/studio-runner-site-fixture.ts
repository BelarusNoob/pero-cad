import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {loadHardwareCatalog,type HardwareDefinition,type HardwareInstallation,type HardwarePart}
  from '../../studio/library/hardware-catalog.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import {clipFixture} from './studio-clip-sites-fixture.js';
import {railFixture} from './studio-rail-sites-fixture.js';
import {drawer} from './studio-hardware-runners-fixture.js';

export function runnerSiteFixture(){
  const rails=railFixture(),clips=clipFixture(rails.parts.length);
  const hook=(anchor:'left'|'right'):HardwarePart=>({
    type:3001,anchor,bind:'moving',name:'Ось задника',targets:['rear'],
    origin:[anchor==='left'?28:-28,21,-287],rotation:[0,1,0,0],
    record:{Name:'Ось задника',DatumMode:1,ParamType:6,ParamOffset:16,
      MinX:-3,MinY:-3,MinZ:-10,MaxX:3,MaxY:3,MaxZ:0,RotHoleIndex:-1,RotEdgeIndex:-1,
      Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:3,Depth:10,DrillMode:2}]}});
  const definition:HardwareDefinition={id:'sample-runner',maker:'Механика',article:'R-1',title:'Учебный механизм',notes:[],
    fit:{nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:160,supportThicknessMm:[16,18],facadeThicknessMm:17,
      facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:0,meshMaxY:23,meshMinZ:-202,reservedAboveWallMm:3,facadeInsetMm:12,
      box:{bottom:'insetRear',depthMm:287,travelMm:261,wallMm:15,bottomMm:14,riseMm:10,gapMm:6}},
    parts:[...rails.parts,...clips.parts,hook('left'),hook('right')]};
  const installation={datum:'От внутренних плоскостей боковин',needs:[{title:'Проверить крепёж'}],
    rails:rails.profile,clips:clips.profile};
  return {definition,installation};
}

export async function runnerSiteCatalog(root:string,
  sample:{definition:HardwareDefinition;installation?:HardwareInstallation}=runnerSiteFixture()){
  const {definition,installation}=sample;
  const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
  const id=definition.id,file=id+'.json',body=JSON.stringify(definition);
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
    items:[{id,file,bytes:Buffer.byteLength(body),sha256:sha(body),installation}]});
  await writeFile(join(root,file),body,{mode:0o600});
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  const hardware=await loadHardwareCatalog(root,sha(index));
  const runners=hardwareRunners(hardware);
  return {definition,installation,hardware,runners,card:runners.templates[0],drawer};
}
