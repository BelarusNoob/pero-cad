import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { geometryBounds } from '../../../packages/web-model/src/frames.ts';
import { plannerFurnitureScene } from '../../../packages/web-model/src/planner-export.ts';
import { buildPlannerScene } from '../../../packages/web-model/src/planner-layout.ts';
import { browserFurnitureEvidence, verifyCadFurnitureCopy } from './cad-furniture-copy.mjs';

const script = fileURLToPath(new URL('./cad-furniture-copy.mjs', import.meta.url));
const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL('../../../crates/b3d-export/target/release/' +
  (process.platform === 'win32' ? 'pero-b3d-export.exe' : 'pero-b3d-export'), import.meta.url));
const hasExporter = Boolean(process.env.BAZIS_B3D_EXPORTER || existsSync(exporter));
const revision = 'ab'.repeat(20);
const digest = 'sha256:' + 'cd'.repeat(32);
const base = 'https://cad-staging.peromebel.by';
const id = suffix => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const panel = 'base-a/side-l';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function furnitureEvidence(b3dSha256, overrides) {
  return { scenario: 'cad-vision-furniture', base, project: id(1), revision: id(2), b3dSha256, status: 'passed', ...overrides };
}

function stagingEvidence(overrides) {
  return { scenario: 'cad-staging-release', base, revision, digest, status: 'passed', ...overrides };
}

const jsonl = (...entries) => '\ufeff' + entries.map(entry => JSON.stringify(entry)).join('\r\n') + '\r\n';

test('выбирает точный браузерный сценарий, исходный SHA и единственный подтверждённый релиз', () => {
  const checksum = 'f'.repeat(64);
  const run = furnitureEvidence(checksum);
  assert.deepEqual(browserFurnitureEvidence(jsonl(stagingEvidence(), { scenario: 'other' }, run), revision, digest, checksum),
    { project: id(1), revision: id(2) });
  assert.throws(() => browserFurnitureEvidence(jsonl(run), revision, digest, checksum), /релиз/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence({ digest: 'sha256:' + '3'.repeat(64) }), run),
    revision, digest, checksum), /релиз/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence(), stagingEvidence(), run), revision, digest, checksum), /релиз/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence(), furnitureEvidence(checksum, { base: 'http://127.0.0.1' })),
    revision, digest, checksum), /браузер/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence(), furnitureEvidence(checksum, { status: 'failed' })),
    revision, digest, checksum), /браузер/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence(), run), revision, digest, '0'.repeat(64)), /браузер/iu);
  assert.throws(() => browserFurnitureEvidence(jsonl(stagingEvidence(), run, run), revision, digest, checksum), /браузер/iu);
});

function fixtures(t, block = { id: 'base-a', templateId: 'base-door', templateVersion: 1, wall: 'back', offsetMm: 1300, elevationMm: 0,
  dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } }) {
  const directory = mkdtempSync(join(tmpdir(), 'pero-b3d-copy-'));
  t.after(() => {
    for (const filename of readdirSync(directory)) unlinkSync(join(directory, filename));
    rmdirSync(directory);
  });
  const room = { widthMm: 4200, depthMm: 3000, heightMm: 2600, wallThicknessMm: 120, openings: [] };
  const kitchen = buildPlannerScene('Кухня', { schemaVersion: 1, room, blocks: [block] });
  const scene = plannerFurnitureScene(kitchen);
  function native(name, layout) {
    const path = join(directory, name + '.b3d');
    const result = spawnSync(exporter, [path], { encoding: 'utf8', input: JSON.stringify(layout), windowsHide: true });
    assert.equal(result.status, 0, result.stderr || 'Ошибка подготовки тестового B3D.');
    return { path, bytes: readFileSync(path) };
  }
  function withPanels(update) {
    return { ...scene, panels: scene.panels.flatMap(item => update(item)) };
  }
  const shift = (part, dx) => ({ ...part, min: [part.min[0] + dx, ...part.min.slice(1)], max: [part.max[0] + dx, ...part.max.slice(1)] });
  return { directory, scene, native, shift, withPanels };
}

test('подтверждает ровно один перенос редактируемой панели в фактическом B3D', { skip: !hasExporter }, t => {
  const { directory, scene, native, shift, withPanels } = fixtures(t);
  const original = native('original', scene);
  const edited = native('edited', withPanels(part => part.id === panel ? shift(part, 25) : part));
  const browser = jsonl(stagingEvidence(), furnitureEvidence(hash(original.bytes)));
  const result = verifyCadFurnitureCopy({ original: original.bytes, edited: edited.bytes, browser, revision, digest });
  assert.equal(result.status, 'passed');
  assert.equal(result.partCount, scene.panels.length + (scene.solids?.length ?? 0));
  assert.deepEqual(result.movedPanel, { id: panel, translationMm: [25, 0, 0], thicknessMm: 16, materialId: 'board-oak' });
  const log = join(directory, 'browser.jsonl'), out = join(directory, 'copy-proof.json');
  writeFileSync(log, browser);
  const args = ['--import', 'tsx', script, '--original', original.path, '--edited', edited.path,
    '--browser-log', log, '--revision', revision, '--digest', digest, '--moved-panel', panel, '--translation=25,0,0', '--out', out];
  const run = spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const proof = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(proof.release, { revision, digest });
  assert.equal(proof.files.original.sha256, hash(original.bytes));
  assert.equal(proof.files.edited.path, edited.path);
  assert.equal(proof.files.browser.sha256, hash(Buffer.from(browser)));
  assert.equal(spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8' }).status, 1);
});

test('отклоняет отсутствие переноса, лишний перенос, потерю детали, другой материал и контекст помещения',
  { skip: !hasExporter }, t => {
    const { scene, native, shift, withPanels } = fixtures(t);
    const original = native('original', scene);
    const expectCopy = (edited, options) => verifyCadFurnitureCopy({ original: original.bytes, edited,
      browser: jsonl(stagingEvidence(), furnitureEvidence(hash(original.bytes))), revision, digest, ...options });
    const moved = withPanels(part => part.id === panel ? shift(part, 25) : part);
    const valid = native('moved', moved);
    assert.throws(() => expectCopy(original.bytes), /ровно одной/iu);
    assert.throws(() => expectCopy(valid.bytes, { movedPanel: 'base-a/side-r' }), /панел/iu);
    assert.throws(() => expectCopy(valid.bytes, { translationMm: [25.001, 0, 0] }), /перенос/iu);
    assert.throws(() => expectCopy(valid.bytes, { minimumThicknessMm: 17 }), /толщин/iu);
    const cases = [
      ['small', withPanels(part => part.id === panel ? shift(part, .5) : part), /1 мм/u],
      ['double', withPanels(part => ['base-a/side-r', panel].includes(part.id) ? shift(part, 25) : part), /ровно одной/iu],
      ['lost', { ...moved, panels: moved.panels.filter(part => part.id !== 'base-a/side-r') }, /состав|идентификатор/iu],
      ['stock', { ...moved, materials: moved.materials.map(material => material.id === 'board-oak' ? { ...material, color: '#ffffff' } : material) }, /материал/iu],
      ['thicker', withPanels(part => part.id === panel ? { ...shift(part, 25), max: [part.max[0] + 27, ...part.max.slice(1)] } : part), /толщин/iu],
      ['geometry', withPanels(part => part.id === panel ? { ...shift(part, 25), max: [part.max[0] + 25, part.max[1], part.max[2] + 2] } : part), /контур/iu],
      ['room', withPanels(part => part.id === panel ? { ...part, id: 'room-context/floor-panel' } : part), /контекст/iu],
    ];
    for (const [label, layout, hint] of cases) assert.throws(() => expectCopy(native(label, layout).bytes), hint);
  });

test('при переносе боковины требует сохранить геометрию штанги в нативном B3D', { skip: !hasExporter }, t => {
  const { scene, native, shift, withPanels } = fixtures(t, { id: 'review-wardrobe', templateId: 'wardrobe-long-hang',
    templateVersion: 1, wall: 'back', offsetMm: 1300, elevationMm: 0,
    dimensions: { widthMm: 850, heightMm: 2200, depthMm: 600 } });
  const side = 'review-wardrobe/side-l';
  const rail = scene.solids.find(solid => solid.id === 'review-wardrobe-bay-main-long-rod-1/solid');
  assert.equal(rail.geometry.height, 818);
  const original = native('original', scene);
  const moved = withPanels(part => part.id === side ? shift(part, 25) : part);
  const expectCopy = edited => verifyCadFurnitureCopy({ original: original.bytes, edited,
    browser: jsonl(stagingEvidence(), furnitureEvidence(hash(original.bytes))), revision, digest });
  assert.equal(expectCopy(native('moved', moved).bytes).movedPanel.id, side);

  const geometry = { ...rail.geometry, height: 823 };
  const altered = { ...rail, geometry, ...geometryBounds(geometry, rail.frame) };
  const edited = native('moved-and-resized-rail', { ...moved, solids: moved.solids.map(solid => solid === rail ? altered : solid) });
  assert.throws(() => expectCopy(edited.bytes), /геометрия тела.*long-rod-1/iu);
});
