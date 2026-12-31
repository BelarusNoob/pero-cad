import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {readMountedGroups,reviewMountedFile} from '../../studio/kernel/mounted-motion.js';
import {hardwareMotionSample} from './studio-hardware-motion-fixture.js';
import {setup} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
test('видимое тело сопоставляет с плитой по отдельным винтам, сохранённый CAD с одним артикулом не теряет экземпляры',async()=>{
  const {b3d}=await hardwareMotionSample();
  const {nativeMeshes,scene}=importB3dWithNativeMeshes(b3d,'проверка');
  const keys=new Set(nativeMeshes.map(p=>p.id));
  const result=readMountedGroups(b3d,keys);
  expect(result.mounts).toHaveLength(1);
  expect(result.mounts[0].meshIds).toEqual([nativeMeshes[0].id]);
  expect(result.mounts[0].panelIds).toEqual([scene.panels.find(p=>p.sourcePartId==='door')!.id]);
  const channels=result.mounts[0].channels!;
  expect(channels).toHaveLength(2);
  expect(channels.every(c=>c.panelId===result.mounts[0].panelIds[0]&&c.diameterMm===4&&c.depthMm===18)).toBe(true);
  expect(channels.map(c=>c.entry[0]).sort((a,b)=>a-b)).toEqual([1,11]);
  expect(result.withoutMesh).toBe(2);
  expect(result.unlinked).toBe(0);
  expect(result.conditional).toBe(false);
  expect(reviewMountedFile(Buffer.from('испорчено'))).toMatchObject({coverage:'unavailable',findings:[]});
});

test('основой являются отдельные установки, общий FastID не склеивает ручки',async()=>{
  const tri=Buffer.alloc(253);
  tri.writeUInt32LE(1);
  tri.writeUInt32LE(1,137);
  [-4,-4,0,4,-4,0,0,4,3,...Array(4).fill([0,0,1]).flat()].forEach((value,i)=>tri.writeFloatLE(value,141+i*4));
  const {prior}=await setup({},false,{buttonMesh:tri});
  const {nativeMeshes,scene}=importB3dWithNativeMeshes(prior.b3d,'проверка');
  const keys=new Set(nativeMeshes.map(p=>p.id));
  const door=scene.panels.find(p=>p.sourcePartId==='face')!;
  const result=readMountedGroups(prior.b3d,keys);
  const items=result.mounts.filter(g=>g.panelIds.includes(door.id));
  expect(items).toHaveLength(2);
  expect(new Set(items.map(v=>v.id)).size).toBe(2);
  expect(items.map(i=>i.channels?.length)).toEqual([1,1]);
  expect(items[0].channels![0].entry[0]).not.toBe(items[1].channels![0].entry[0]);
  expect(new Set(items.flatMap(v=>v.meshIds)).size).toBe(2);
  expect(result.withoutMesh).toBeGreaterThan(0);
  expect(result.conditional).toBe(false);
});
