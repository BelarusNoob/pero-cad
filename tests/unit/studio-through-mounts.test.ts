import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {verifyTrial} from '../../studio/agent/archive.js';
import {checkDrilling} from '../../studio/agent/adapt-mounts.js';
import {adaptMounts,repeatMounts} from '../../studio/agent/repeat-mounts.js';
import {receiptMessages} from '../../studio/agent/finish-history.js';
import {storedPlacements} from '../../studio/agent/hardware-request.js';
import {visibleHardware} from '../../studio/server/runner-receipts.js';
import {turn} from './studio-mount-fixture.js';
import {throughLibrary,throughPanel,throughSites} from './studio-through-block-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});
async function library(approved=true){
  const folder=await mkdtemp(join(tmpdir(),'through-'));
  temp.push(folder);
  return throughLibrary(folder,approved);
}

test('сквозные отверстия следуют за толщиной, комплектный винт не переносится без проверки',async()=>{
  const snap=await throughPanel(18),legacy=turn(snap,await library(false));
  const nominal=await legacy.run('mount_hardware','first',{placements:throughSites});
  const lib=await library(),active=turn(snap,lib);
  const old=await active.run('mount_hardware','add',{placements:throughSites});
  expect(nominal.sha256).toBe(old.sha256);
  expect(active.file!.b3d.equals(legacy.file!.b3d)).toBe(true);
  expect(JSON.stringify(old.installation)).toContain('М4×22');
  expect(JSON.stringify(old)).not.toContain('unselected');
  const next=await throughPanel(16,'b','a');
  const prior=legacy.file!;
  const rebuilt=await adaptMounts(snap,next,prior,legacy.history,lib);
  const {file}=rebuilt;
  if(!('hardware'in file))throw Error();
  expect(file.hardware.items.map(p=>p.through?.status)).toEqual(['unselected','unselected']);
  expect(file.hardware.items[0].catalogParts![1].name).toContain('не выбран');
  expect(file.hardware.items[1].catalogParts).toBeUndefined();
  expect(auditBoring(file.b3d).holes.map(h=>h.depthMm)).toEqual([16,16,16,16]);
  expect(()=>checkDrilling(prior,file)).toThrow();
  const native=importB3dWithNativeMeshes(file.b3d,'проверка');
  expect(native.nativeMeshes).toHaveLength(2);
  expect(native.scene.motions![0].tracks[0].partIds).toHaveLength(3);
  const history=receiptMessages(rebuilt.receipts,1);
  const receipt=visibleHardware(history,new Set(),new Set(),new Set([file.callId]),next,file,[]);
  expect(receipt?.items[0].through).toMatchObject({referenceMm:18,thicknessMm:16,diameterMm:5,status:'unselected'});
  const api=turn(next,lib,history,file);
  const catalog=await api.run('hardware_catalog','c',{});
  expect(catalog.assembly.through).toHaveLength(2);
  expect(JSON.stringify(catalog.installation)).not.toContain('М4×22');
  expect(JSON.stringify(catalog.installation)).toContain('Проверить прилегание');
  const restored=await adaptMounts(next,await throughPanel(18,'c','b'),file,history,lib);
  expect(restored.file.b3d.equals(prior.b3d)).toBe(true);
});

test('выбор предлагаемого винта относится к одной установке и сохраняется при повторной сборке',async()=>{
  const lib=await library(),snap=await throughPanel(20),agent=turn(snap,lib);
  const r=await agent.run('mount_hardware','draft',{placements:throughSites});
  expect(r.through.map((t:{status:string})=>t.status)).toEqual(['unselected','unselected']);
  const original=agent.file!;
  const selected=await agent.run('mount_hardware','choose',{placements:[{key:'grip',screwVariant:'m4-24'}]});
  expect(selected.through[0]).toMatchObject({key:'grip',status:'proposed',lengthMm:24,projectionMm:4,variantId:'m4-24'});
  expect(JSON.stringify(selected.installation)).not.toContain('М4×22');
  expect(JSON.stringify(selected.installation)).toContain('М4×24');
  const file=agent.file;
  if(!file||!('hardware'in file))throw Error();
  expect(file.hardware.items[1].through?.status).toBe('unselected');
  expect(file.b3d.equals(original.b3d)).toBe(false);
  expect(auditBoring(file.b3d)).toEqual(auditBoring(original.b3d));
  verifyTrial(file,snap);
  const broken=structuredClone(file.hardware);
  broken.items[0].through!.projectionMm=15;
  expect(()=>verifyTrial({...file,hardware:broken},snap)).toThrow();
  const altered=structuredClone(selected);
  delete altered.placements[0].screwVariant;
  expect(()=>storedPlacements(file,altered)).toThrow();
  const again=await repeatMounts(snap,await throughPanel(20,'b','a'),file,agent.history,lib);
  expect(again.file.b3d.equals(file.b3d)).toBe(true);
  const next=turn(snap,lib,[...agent.history],file);
  await next.run('mount_hardware','reset',{placements:[{key:'grip',clearScrew:true}]});
  expect(next.file?.b3d.equals(original.b3d)).toBe(true);
  await expect(agent.run('mount_hardware','wrong',{placements:[{key:'grip',screwVariant:'m4-20'}]})).rejects.toThrow();
  await expect(agent.run('mount_hardware','both',{placements:[{key:'grip',screwVariant:'m4-24',clearScrew:true}]})).rejects.toThrow();
  await expect(agent.run('mount_hardware','embedded',{placements:[{key:'other',screwVariant:'m4-24'}]})).rejects.toThrow();
});

test('отсутствие профиля не делает произвольную присадку сквозной и не разрешает выбрать вариант по имени',async()=>{
  const api=await library(false);
  await expect(turn(await throughPanel(16),api).run('mount_hardware','fail',{placements:throughSites})).rejects.toThrow();
  await expect(turn(await throughPanel(18),api).run('mount_hardware','fail',{placements:[{
    ...throughSites[0],screwVariant:'m4-20'}]})).rejects.toThrow();
});
