import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {loadHardwareCatalog,type HardwareDefinition,type HardwarePart} from '../../studio/library/hardware-catalog.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import {assessRunner} from '../../studio/agent/runner-fit.js';
import {assembleTrial,targetSummary} from '../../studio/agent/runner-trial.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {drawer,section} from './studio-hardware-runners-fixture.js';

const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function specimen(stages:number[]):HardwareDefinition{
  const tri=Buffer.alloc(253);
  tri.writeUInt32LE(1);
  tri.writeUInt32LE(1,137);
  [0,0,0,3,0,0,0,3,1,...Array(4).fill([0,0,1]).flat()].forEach((v,i)=>tri.writeFloatLE(v,141+i*4));
  const mesh=(anchor:'left'|'right',bind:'fixed'|'moving',originX:number,travelMm?:number):HardwarePart=>({
    type:10000,anchor,bind,origin:[originX,0,-40],rotation:[0,0,0,1],travelMm,name:'Профиль',
    material:'Металл',triData:tri.toString('base64'),edges:Buffer.alloc(4).toString('base64'),
  });
  const mounting=(anchor:'left'|'right'):HardwarePart=>({
    type:3001,anchor,bind:'fixed',name:'Ось профиля',origin:[0,8,-35],rotation:[0,0,0,1],
    targets:anchor==='left'?['leftSupport','leftSupport']:['rightSupport','rightSupport'],
    record:{Name:'Две точки',DatumMode:1,ParamOffset:0,MinX:-8,MaxX:8,MinY:-3,MaxY:3,MinZ:-75,MaxZ:3,
      RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[0,-72].map(Z=>({
        X:0,Y:0,Z,DirX:anchor==='left'?-1:1,DirY:0,DirZ:0,Radius:2,Depth:8,DrillMode:2}))},
  });
  return {id:'custom',article:'A-2',maker:'Фабрика',title:'Произвольное выдвижение',notes:['Образец для сравнения.'],
    fit:{nominalMm:300,physicalDepthMm:314,minWidthExclusiveMm:160,supportThicknessMm:[18],facadeThicknessMm:17,
      facadeOffsetZMm:0,baseOffsetYMm:14,meshMinY:-12,meshMaxY:30,meshMinZ:-305,reservedAboveWallMm:3,facadeInsetMm:12,
      box:{bottom:'insetRear',depthMm:287,travelMm:261,wallMm:15,bottomMm:14,riseMm:10,gapMm:6}},
    parts:[mesh('left','fixed',1),mesh('right','moving',-5),...stages.map(d=>mesh('left','moving',3,d)),
      mounting('left'),mounting('right')]};
}

async function setup(doc:HardwareDefinition){
  const root=await mkdtemp(join(tmpdir(),'studio-mount-'));
  try{
    const body=JSON.stringify(doc),file=doc.id+'.json';
    const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
      items:[{id:doc.id,file,sha256:sha(body),bytes:Buffer.byteLength(body)}]});
    await writeFile(join(root,file),body,{mode:0o600});
    await writeFile(join(root,'index.json'),index,{mode:0o600});
    return {root,catalog:hardwareRunners(await loadHardwareCatalog(root,sha(index)))};
  }catch(e){await rm(root,{recursive:true,force:true});throw e;}
}

it('сохраняет самостоятельные артикулы, отделяет распределённые пары от одиночных установок',()=>{
  const {parts,...base}=specimen([]);
  const card={...base,owners:2,axes:4,meshes:2,travelStagesMm:[]};
  const runners=hardwareRunners({templates:[card,{...card,id:'second',maker:'Другая фабрика'},
    {...card,id:'handle',fit:{thicknessMm:17}}],recheck:async()=>{}});
  expect(runners.templates.map(c=>c.hardwareId)).toEqual(['custom','second']);
  expect(runners.templates[0].notes).toEqual(['Образец для сравнения.']);
  expect(runners.templates[0]).not.toHaveProperty('parts');
  expect(runners.templates[0]).not.toHaveProperty('clipAdjustmentZMm');
});

it.skipIf(!hasB3dExporter).each([3001,10000])('принимает паспорт только с частями %s и не приписывает недостающие данные',async type=>{
  const doc=specimen([]);
  doc.parts=doc.parts.filter(p=>p.type===type);
  const {root,catalog}=await setup(doc);
  try{
    const card=catalog.templates[0];
    const snapshot=await section(card,exporter,604);
    const report=assessRunner(snapshot,drawer,card);
    const {file,boring}=await assembleTrial(snapshot,catalog,card,[{report,parts:drawer}],'test');
    expect(file.meshes).toBe(type===10000?2:0);
    expect(file.runnerOwners).toBe(type===3001?2:0);
    expect(boring.matched).toBe(type===3001?4:0);
    expect(boring.coverage).toBe(type===3001?'checked':'unavailable');
  }finally{await rm(root,{force:true,recursive:true});}
});

it.skipIf(!hasB3dExporter).each([[],[90],[173,90,90]].map(stages=>({stages})))(
  'переносит паспорт с вылетами $stages, различает количество владельцев и их осей',async({stages})=>{
    const {root,catalog}=await setup(specimen(stages));
    try{
      const card=catalog.templates[0];
      const snapshot=await section(card,exporter,604);
      const original=Buffer.from(snapshot.artifact.b3d);
      const report=assessRunner(snapshot,drawer,card);
      expect(report.status).toBe('candidate');
      expect(report.notes).toContain('Образец для сравнения.');
      expect(report.notes.join(' ')).not.toMatch(/клипс|undefined/);
      const bind={parts:drawer,report};
      const {file,boring}=await assembleTrial(snapshot,catalog,card,[bind],'trial');
      expect(snapshot.artifact.b3d).toEqual(original);
      expect(file).toMatchObject({meshes:stages.length+2,runnerAxes:4,runnerOwners:2});
      expect(boring).toMatchObject({coverage:'checked',expected:4,matched:4,releaseAllowed:false});
      const {scene}=importB3dWithNativeMeshes(file.b3d,'Узел');
      const moving=scene.motions![0].tracks.flatMap(t=>t.partIds.map(()=>t.type==='slide'?-t.offset[2]:0));
      expect(moving.map(Math.round).sort((a,b)=>a-b)).toEqual([...stages,...Array(6).fill(261)].sort((a,b)=>a-b));
      const audit=auditBoring(file.b3d);
      const targets=new Map<number,string[]>();
      for(const h of audit.holes)targets.set(h.ownerId,[h.sourceId!,h.sourceId!]);
      const reordered={...audit,holes:[...audit.holes].reverse()};
      expect(targetSummary(reordered,targets).matched).toBe(4);
      const altered=structuredClone(audit);
      altered.holes[1].holeIndex=0;
      expect(targetSummary(altered,targets).coverage).toBe('partial');
      expect(targetSummary(altered,targets).matched).toBeLessThan(4);
      await expect(assembleTrial(snapshot,catalog,card,[bind,bind],'dup')).rejects.toThrow();
      const misplaced={parts:{...drawer,leftSupport:drawer.rightSupport},report};
      await expect(assembleTrial(snapshot,catalog,card,[misplaced],'wrong')).rejects.toThrow();
      await expect(assembleTrial(snapshot,{templates:[card],recheck:async()=>{}},card,[bind],'old')).rejects.toThrow();
    }finally{await rm(root,{force:true,recursive:true});}
  });
