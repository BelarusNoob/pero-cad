import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {assessRunner} from '../../studio/agent/runner-fit.js';
import {assembleTrial} from '../../studio/agent/runner-trial.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';
import {exporter,setup} from './studio-mount-fixture.js';

it.skipIf(!hasB3dExporter)('сохраняет четыре сквозных проёма вкладного задника и карту осей после монтажа в B3D',async()=>{
  const {library}=await setup();
  const catalog=library.runners!,card=catalog.templates[0];
  const model=await section(card,exporter,564,247);
  const scene=model.result.scene;
  for(const p of scene.panels){
    p.min[1]+=18;
    p.max[1]+=18;
    if(p.id==='l'||p.id==='r')p.max[2]=497;
    else if(p.id==='base'||p.id==='cap')p.max[2]=479;
    else if(p.id==='spine'){
      p.min=[18,18,479];
      p.max=[582,282,497];
    }else continue;
    const [u,v]={xy:[0,1],yz:[1,2],xz:[0,2]}[p.plane];
    const x=p.max[u]-p.min[u],y=p.max[v]-p.min[v];
    p.contours=[[{type:'line',start:[0,0],end:[x,0]},{type:'line',start:[x,0],end:[x,y]},
      {type:'line',start:[x,y],end:[0,y]},{type:'line',start:[0,y],end:[0,0]}]];
    if(p.id==='spine')for(const a of [42,522])for(const b of [34,230])
      p.contours.push([{type:'circle',center:[a,b],radius:4.5}]);
  }
  model.artifact=await deliverArtifact(scene,exporter);
  expect(model.artifact.readback.complete).toBe(true);
  const read=(bytes:Buffer)=>importB3dWithNativeMeshes(bytes,'Сверка').scene.panels.find(p=>p.sourcePartId==='spine')!.contours;
  const before=read(model.artifact.b3d);
  expect(before).toHaveLength(5);
  const report=assessRunner(model,drawer,card);
  expect(report).toMatchObject({status:'candidate',backPlacement:'inset',actual:{freeDepthMm:479},
    backSupport:{circularOpenings:4},releaseAllowed:false});
  const {file}=await assembleTrial(model,catalog,card,[{parts:drawer,report}],'fit');
  expect(read(file.b3d)).toEqual(before);
  const audit=auditBoring(file.b3d);
  expect(audit).toMatchObject({coverage:'checked',matched:2,panels:10});
  expect(audit.holes.map(h=>h.sourceId)).toEqual(['l','l']);
  expect(audit.holes.map(h=>h.entry.map(Math.round))).toEqual([[582,40,35],[582,40,107]]);
});

it.skipIf(!hasB3dExporter)('переносит примерку на две ширины с реальным примыканием вкладного задника в B3D',async()=>{
  const {library}=await setup();
  const catalog=library.runners!,card=catalog.templates[0];
  for(const width of [500,600]){
    const model=await section(card,exporter,width);
    const scene=model.result.scene;
    for(const panel of scene.panels){
      if(panel.id==='l'||panel.id==='r')panel.max[2]+=4;
      else if(panel.id==='spine'){
        panel.min[0]+=18;
        panel.max[0]-=18;
      }else continue;
      const [u,v]=panel.plane==='yz'?[1,2]:[0,1];
      const x=panel.max[u]-panel.min[u],y=panel.max[v]-panel.min[v];
      panel.contours=[[{type:'line',start:[0,0],end:[x,0]},{type:'line',start:[x,0],end:[x,y]},
        {type:'line',start:[x,y],end:[0,y]},{type:'line',start:[0,y],end:[0,0]}]];
    }
    model.artifact=await deliverArtifact(scene,exporter);
    const initial=Buffer.from(model.artifact.b3d);
    const report=assessRunner(model,drawer,card);
    expect(report).toMatchObject({status:'candidate',backPlacement:'inset',
      actual:{openingWidthMm:width,freeDepthMm:314,leftRearExtensionMm:4,rightRearExtensionMm:4},
      required:{boxWidthMm:width-12,bottomWidthMm:width-44}});
    const {file}=await assembleTrial(model,catalog,card,[{parts:drawer,report}],'fit');
    const audit=auditBoring(file.b3d);
    expect(audit).toMatchObject({coverage:'checked',matched:2,panels:10});
    expect(audit.holes.map(h=>h.sourceId)).toEqual(['l','l']);
    expect(audit.holes.map(h=>h.entry.map(Math.round))).toEqual([[width+18,22,35],[width+18,22,107]]);
    expect(model.artifact.b3d.equals(initial)).toBe(true);
  }
});
