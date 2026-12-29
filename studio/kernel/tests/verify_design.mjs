// Запуск доверенного контрольного изделия через тот же изолированный исполнитель.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createKernel } from '../runtime/program.ts';
import { makeArtifact } from '../artifact.ts';

const [profile, image, path] = process.argv.slice(2);
const exporter = process.env.BAZIS_B3D_EXPORTER;
if (!path || !exporter || !['vm', 'runsc'].includes(profile))
  throw new Error(
    'Укажите профиль vm или runsc, идентификатор образа и новый каталог. Требуется BAZIS_B3D_EXPORTER.',
  );
const kernel = createKernel({ runtime: profile, image, timeoutMs: 480_000 });
const root = resolve(path);
await mkdir(root);
const source = await readFile(new URL('../examples/console_table.py', import.meta.url), 'utf8');
// Визуализация образцов в браузере. Эти настройки не переименовывают материалы в B3D.
const appearance = { walnut: 'wood', ash: 'wood', espresso: 'wood', brass: 'metal' };
const ids = (result) => result.readback.parts.map((p) => p.id).sort();
let previous;
for (const width of [1100, 1300]) {
  const dir = join(root, 'v' + width);
  await mkdir(dir);
  const save = (file, bytes) => writeFile(join(dir, file), bytes, { flag: 'wx' });
  const model = await kernel({ source, params: { width } });
  await save('model.json', JSON.stringify(model.scene));
  await save('receipt.json', JSON.stringify(model.proof, null, 2));
  const result = await makeArtifact(model.scene, exporter);
  assert.equal(result.readback.parts.length, 22);
  assert.equal(result.readback.slides.length, 1);
  const slide = result.readback.slides[0];
  assert.deepEqual(slide.movingIds, [
    'drawer-back',
    'drawer-bottom',
    'drawer-front',
    'drawer-left',
    'drawer-right',
    'face',
    'knob',
  ]);
  assert.deepEqual(slide.delta, [0, 0, -300]);
  assert.deepEqual(slide.origin, [width / 2, 648, 8]);
  const { min, max } = result.scene.bounds;
  const span = max.map((v, i) => Math.round(v - min[i]));
  assert.deepEqual(span, [width, 750, 442]);
  assert.equal(result.scene.panels.length, 17);
  assert.equal(result.scene.solids?.length, 5);
  assert.equal(result.readback.parts.flatMap((p) => p.cuts).length, 4);
  if (previous) {
    assert.deepEqual(ids(previous), ids(result));
    assert.notEqual(previous.hashes.b3d, result.hashes.b3d);
    assert.notEqual(previous.hashes.glb, result.hashes.glb);
    const find = (r, id) => r.readback.parts.find((p) => p.id === id);
    const x = (r, id) => find(r, id).bounds.min[0];
    assert.ok(Math.abs(x(result, 'knob') - x(previous, 'knob') - 100) < 0.002);
    assert.ok(Math.abs(x(result, 'leg-front-right') - x(previous, 'leg-front-right') - 200) < 0.002);
    assert.ok(Math.abs(x(result, 'leg-front-left') - x(previous, 'leg-front-left')) < 0.002);
  }
  previous = result;
  const report = {
    hashes: result.hashes,
    checks: result.readback,
    appearance,
    issues: result.issues,
    sourceHash: createHash('sha256').update(source).digest('hex'),
  };
  await save('model.b3d', result.b3d);
  await save('model.glb', result.glb);
  await save('scene.json', JSON.stringify(result.scene));
  await save('report.json', JSON.stringify(report, null, 2));
  console.log({ width, hashes: result.hashes, elapsedMs: model.proof.elapsedMs, issues: result.issues });
}
