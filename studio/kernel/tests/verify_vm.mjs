// Проверка доверенных примеров на закреплённой версии образа без веб-сервера и ключей ИИ.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createKernel } from '../runtime/program.ts';
import { readbackB3d } from '../readback.ts';

const [profile,image,path] = process.argv.slice(2);
const exporter = process.env.BAZIS_B3D_EXPORTER;
if (!path || !exporter || !['vm','runsc'].includes(profile))
  throw new Error('Укажите профиль vm или runsc, идентификатор образа и новый каталог. Требуется BAZIS_B3D_EXPORTER.');
const kernel = createKernel({runtime:profile, image, timeoutMs:240_000});
const directory = resolve(path);
await mkdir(directory);
const source = await readFile(new URL('../examples/drawer.py',import.meta.url),'utf8') +
  '\nmake = build\ndef build(width):\n    return scene_for_export(make(width))\n';
const digest = value=>createHash('sha256').update(value).digest('hex');
const receipts=[];
for(const width of [500,680]) {
  const {scene, proof, status} = await kernel({source,params:{width}});
  assert.equal(status,'calculated');
  const input = JSON.stringify(scene);
  assert.equal(digest(input),proof.sceneHash);
  const target = join(directory,'drawer-'+width+'.b3d');
  const result = spawnSync(exporter,[target],{input,encoding:'utf8',timeout:30000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  const bytes = await readFile(target);
  const measurement = readbackB3d(bytes,scene);
  assert.ok(measurement.complete);
  assert.equal(measurement.parts.length,9);
  assert.equal(measurement.slides.length,1);
  assert.deepEqual(measurement.slides[0].movingIds,['back','bottom','face','front','knob','side-left','side-right']);
  assert.deepEqual(measurement.slides[0].delta,[0,0,-350]);
  assert.deepEqual(measurement.slides[0].origin,[width/2,100,-20]);
  await writeFile(join(directory,'drawer-'+width+'.json'),input,{flag:'wx'});
  const receipt={width,...proof,sha256:digest(bytes),movingParts:7};
  receipts.push(receipt);
  console.log(receipt);
}
assert.notEqual(receipts[0].inputHash,receipts[1].inputHash);
assert.notEqual(receipts[0].sceneHash,receipts[1].sceneHash);
const file=join(directory,'report.json');
await writeFile(file,JSON.stringify(receipts,null,2)+'\n',{flag:'wx'});
