import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {adaptMounts} from '../../studio/agent/repeat-mounts.js';
import {storedPlacements} from '../../studio/agent/hardware-request.js';
import {visibleHardware} from '../../studio/server/runner-receipts.js';
import {verifyTrial} from '../../studio/agent/archive.js';
import {turn} from './studio-mount-fixture.js';
import {pin,bearingBlock as fixture,bearingLibrary as library} from './studio-bearing-block-fixture.js';

const test=it.skipIf(!hasB3dExporter);

const id=pin.id;
const oldSteps=[
  {key:'one',id,panel:'l',side:'right',uMm:-84,vMm:-12.474479},
  {key:'two',id,panel:'l',side:'right',uMm:87,vMm:-12.474479},
  {key:'three',id,panel:'r',side:'left',uMm:105,vMm:-12.474479},
  {key:'four',id,panel:'r',side:'left',uMm:-66,vMm:-12.474479},
];
const places=oldSteps.map(({key,id,panel},i)=>({key,id,panel,
  bearing:{panel:'deck',edge:i%2?'back':'front',offsetMm:37}}));
test('сверяет уже выданные произвольные назначения без повторного монтажа, показывает щель и разное положение опор',async()=>{
  const snap=await fixture(),original=turn(snap,await library(false));
  await original.run('mount_hardware','first',{placements:oldSteps});
  const old=original.file!;
  const agent=turn(snap,await library(),[...original.history],old);
  const check=await agent.run('plan_support','read',{panel:'deck'});
  expect(check).toMatchObject({revisionId:snap.id,sha256:old.sha256,releaseAllowed:false});
  expect(check.measured.rows).toHaveLength(4);
  expect(check.measuredKeys).toEqual(['one','two','three','four']);
  const part=await agent.run('plan_support','two-only',{panel:'deck',keys:['one','three']});
  expect(part.measuredKeys).toEqual(['one','three']);
  for(const row of check.measured.rows){
    expect(row.seated).toBe(false);
    expect(row.gapMm).toBeCloseTo(.974479,5);
    expect(row.overlapMm).toBeCloseTo(8);
    expect(row.shoulderClearanceMm).toBeCloseTo(0);
  }
  expect(check.measured.notes.join(' ')).toContain('21');
  expect(check.measured.rows.map((v:{fromEdgesMm:{front:number}})=>v.fromEdgesMm.front)).toEqual([37,208,16,187]);
  expect(agent.file).toBeUndefined();
  const response=await agent.run('mount_hardware','fix',{placements:places.map(({key,bearing})=>({key,bearing}))});
  expect(response.placements).toEqual(places);
  expect(response.bearings.rows).toHaveLength(4);
  const file=agent.file;
  if(!file||!('hardware'in file))throw Error();
  expect(file.sha256).not.toBe(old.sha256);
  expect(file.bearings!.rows.every(row=>row.seated&&row.gapMm===0&&row.overlapMm===8)).toBe(true);
  verifyTrial(file,snap);
  expect(storedPlacements(file,response)).toEqual(places);
  const history=agent.history;
  const report=visibleHardware(history,new Set(),new Set(),new Set(['fix']),snap,file,[]);
  expect(report?.bearings?.rows.map(r=>[r.panel,r.host])).toEqual([
    ['Полка','Опора №1'],['Полка','Опора №1'],['Полка','Опора №2'],['Полка','Опора №2']]);
  expect(JSON.stringify(report?.bearings)).not.toMatch(/deck|four|positionMm|sourceId/);
  const weak=structuredClone(response);
  weak.placements[0].bearing.offsetMm=17;
  expect(()=>storedPlacements(file,weak)).toThrow();
  const forged=structuredClone(file.bearings!);
  forged.rows[0].seated=true;forged.rows[0].gapMm=2;
  expect(()=>verifyTrial({...file,bearings:forged},snap)).toThrow();
  const raw=await agent.run('mount_hardware','again',{placements:oldSteps});
  expect(raw.placements).toEqual(oldSteps);
  expect(agent.file?.sha256).toBe(old.sha256);
});

test('выдаёт привязки от граней плиты и переносит все четыре сверления при изменении стойки и полки',async()=>{
  const api=await library(),snap=await fixture();
  const agent=turn(snap,api);
  const preview=await agent.run('plan_support','preview',{panel:'deck',
    placements:places.map(({key,id,panel,bearing})=>({key,id,panel,edge:bearing.edge,offsetMm:bearing.offsetMm}))});
  expect(preview.placements).toEqual(places);
  expect(preview.planned.rows.every((r:{seated:boolean})=>r.seated)).toBe(true);
  expect(agent.file).toBeUndefined();
  await agent.run('mount_hardware','set',{placements:preview.placements});
  const first=agent.file!;
  const after=await fixture({id:'next',front:28,depth:247,bottom:378,hostZ:0,width:612});
  const {file}=await adaptMounts(snap,after,first,agent.history,api);
  if(!('hardware'in file))throw Error();
  expect(file.bearings!.rows.map(r=>r.gapMm)).toEqual([0,0,0,0]);
  const holes=auditBoring(file.b3d).holes;
  expect(holes).toHaveLength(4);
  for(const [i,h] of holes.entries()){
    expect(h.entry[0]).toBeCloseTo([594,594,18,18][i],7);
    expect(h.entry[1]).toBeCloseTo(375.5,7);
    expect(h.entry[2]).toBeCloseTo([65,238,65,238][i],7);
  }
  await expect(agent.run('mount_hardware','bad',{placements:[{...places[0],uMm:40}]})).rejects.toThrow();
  await expect(agent.run('plan_support','missing',{panel:'missing'})).rejects.toThrow();
});

test('без подтверждённого профиля измерения не назначаются по имени, артикулу или одному сверлению',async()=>{
  const snap=await fixture(),api=await library(false),agent=turn(snap,api);
  await agent.run('mount_hardware','old',{placements:oldSteps});
  expect(agent.file).toBeDefined();
  await expect(agent.run('mount_hardware','new',{placements:places})).rejects.toThrow();
});
