import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {adaptMounts,repeatMounts} from '../../studio/agent/repeat-mounts.js';
import {checkDrilling,checkTransferredHardware,checkTargets} from '../../studio/agent/adapt-mounts.js';
import {receiptMessages} from '../../studio/agent/finish-history.js';
import {makeHardwareTrial} from '../../studio/agent/hardware-tools.js';
import type {HardwareTrial} from '../../studio/agent/archive.js';
import {turn} from './studio-mount-fixture.js';
import {throughLibrary,throughPanel,throughSites} from './studio-through-block-fixture.js';

const test=it.skipIf(!hasB3dExporter);
const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});
async function library(approved=true){
  const folder=await mkdtemp(join(tmpdir(),'mount-transfer-'));
  temp.push(folder);
  return throughLibrary(folder,approved);
}

test('повторно пересчитывает проходы на двух новых толщинах и сохраняет владельцев и неизменность отделочного повтора',async()=>{
  const lib=await library(),old=await throughPanel(16),next=await throughPanel(22,'b','a');
  const start=turn(old,lib);
  await start.run('mount_hardware','start',{placements:throughSites});
  const moved=await adaptMounts(old,next,start.file!,start.history,lib);
  if(!('hardware'in moved.file))throw Error();
  expect(moved.file.hardware.items.map(i=>i.through?.thicknessMm)).toEqual([22,22]);
  const drill=auditBoring(moved.file.b3d);
  expect(drill).toMatchObject({matched:4,owners:3,through:4,coverage:'checked'});
  expect(drill.holes.every(h=>h.sourceId==='face'&&h.diameterMm===5&&h.depthMm===22)).toBe(true);
  await expect(repeatMounts(old,next,start.file!,start.history,lib)).rejects.toThrow();
  const back=await adaptMounts(next,await throughPanel(16,'c','b'),moved.file,receiptMessages(moved.receipts,1),lib);
  expect(back.file.b3d.equals(start.file!.b3d)).toBe(true);
});

test('выбранный винт нельзя молча заменить или потерять при смене толщины, даже при возврате на номинал',async()=>{
  const lib=await library(),old=await throughPanel(20),start=turn(old,lib);
  await start.run('mount_hardware','start',{placements:[throughSites[1],{...throughSites[0],screwVariant:'m4-24'}]});
  const bytes=Buffer.from(start.file!.b3d);
  for(const t of [16,18,21]){
    await expect(adaptMounts(old,await throughPanel(t,'b','a'),start.file!,start.history,lib))
      .rejects.toThrow(/grip.*clearScrew/u);
  }
  expect(start.file!.b3d.equals(bytes)).toBe(true);
  const same=await adaptMounts(old,await throughPanel(20,'b','a'),start.file!,start.history,lib);
  expect(same.file.b3d.equals(bytes)).toBe(true);
});

test('разрешение на глубину связано с двумя реальными картами, владельцами и сторонами входа',async()=>{
  const lib=await library(),hardware=lib.hardware!,noMap=(await library(false)).hardware!;
  const old=await throughPanel(18),next=await throughPanel(16,'b','a');
  const a=await makeHardwareTrial(old,noMap,throughSites,'a');
  const b=await makeHardwareTrial(next,hardware,throughSites,'b');
  const check=(file:HardwareTrial)=>checkTransferredHardware(a,file,throughSites,hardware);
  expect(()=>checkDrilling(a,b)).toThrow();
  await expect(check(b)).resolves.toBeUndefined();
  await expect(checkTransferredHardware(a,b,throughSites,noMap)).rejects.toThrow();
  expect(()=>checkTargets(next,[],[],throughSites,noMap)).toThrow();
  const flipped=await makeHardwareTrial(next,hardware,[{...throughSites[0],side:'back'},throughSites[1]],'wrong');
  await expect(check(flipped)).rejects.toThrow();
  const reversed=await makeHardwareTrial(next,hardware,[throughSites[1],throughSites[0]],'wrong');
  await expect(check({...reversed,hardware:b.hardware})).rejects.toThrow();
  const broken=structuredClone(b.hardware);
  broken.items[0].catalogParts![1].name='Чужой комплект';
  await expect(check({...b,hardware:broken})).rejects.toThrow();
  const wrong=structuredClone(b.hardware);
  wrong.items[1].through!.diameterMm=6;
  await expect(check({...b,hardware:wrong})).rejects.toThrow();
  const original=structuredClone(a.hardware);
  original.items[0].catalogParts![1].count=3;
  await expect(checkTransferredHardware({...a,hardware:original},b,throughSites,hardware)).rejects.toThrow();
});

test('одинаковое имя или общий FastID не разрешает незаметно перенести отдельную установку на другую пласть',async()=>{
  const lib=await library(),catalog=lib.hardware!;
  const sites=[throughSites[0],{...throughSites[0],key:'twin',vMm:-40}];
  const old=await throughPanel(18),next=await throughPanel(19,'b','a');
  const a=await makeHardwareTrial(old,catalog,sites,'a');
  const b=await makeHardwareTrial(next,catalog,sites,'b');
  expect(new Set(auditBoring(a.b3d).holes.map(h=>h.fastId)).size).toBe(1);
  await expect(checkTransferredHardware(a,b,sites,catalog)).resolves.toBeUndefined();
  const other=await makeHardwareTrial(next,catalog,[sites[0],{...sites[1],side:'back'}],'b');
  await expect(checkTransferredHardware(a,other,sites,catalog)).rejects.toThrow();
});
