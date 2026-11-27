import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';
import { cameraInScene, measureCompound, parseCompoundFixture } from './compound-fixture.mjs';
import { verifyReferenceEvidence } from './reference-evidence.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function visibleAssemblyParts(scene, assemblyIds, alignment) {
  const selected = new Set();
  const assignedElsewhere = new Set();
  for (const assembly of alignment.assemblies) {
    const target = assemblyIds.includes(assembly.id) ? selected : assignedElsewhere;
    for (const id of assembly.partIds) target.add(id);
  }
  const inventory = [...scene.panels, ...scene.solids ?? []];
  const declaredModules = new Set(scene.modules.map(module => module.id));
  const completeModules = new Set(inventory.filter(part => selected.has(part.id) && declaredModules.has(part.moduleId))
    .map(part => part.moduleId));
  // Datum selection can miss a module's thin roof or floor. Include the
  // complete enclosure unless a separate signed assembly also uses it.
  for (const part of inventory) {
    if (assignedElsewhere.has(part.id) && !selected.has(part.id)) completeModules.delete(part.moduleId);
  }
  return inventory.filter(part => selected.has(part.id) || completeModules.has(part.moduleId)).map(part => part.id);
}

function measureRegion(scene, glb, source, view, region, alignment) {
  const { id, assemblies, ...labels } = region;
  const partIds = assemblies && visibleAssemblyParts(scene, assemblies, alignment);
  const { regions, ...registration } = view;
  const result = verifyPhotoProjection(glb, {
    ...registration, ...labels, imageSha256: view.sourceSha256, camera: cameraInScene(alignment, view.camera),
    partIds, matchEdgesAcrossMask: 'observed-transitions',
  }, source, scene);
  const points = labels.contours.flat();
  const [width, height] = [0, 1].map(axis =>
    Math.max(...points.map(point => point[axis])) - Math.min(...points.map(point => point[axis])));
  const extent = Math.max(width, height), correction = Math.min(width, height) / extent;
  const boundaryFraction = result.peak.distancePx / extent;
  const heldOut = result.heldOut.map(point => ({ ...point, boundaryFraction: point.boundaryFraction * correction }));
  return { ...result, id, sourceSha256: view.sourceSha256, boundaryFraction, heldOut, partIds,
    pass: result.silhouetteIoU >= appearanceLimits.silhouetteIoU && boundaryFraction <= appearanceLimits.boundaryFraction &&
      heldOut.every(point => point.boundaryFraction <= appearanceLimits.boundaryFraction) };
}

export async function verifyCompoundReference({ scene, glb, native, sources, fixture }) {
  verifyB3dParts(native, scene);
  verifyGlbParts(glb, scene);
  for (const view of fixture.views ?? []) {
    const source = sources.get(view.sourceSha256);
    assert.ok(source && hash(source) === view.sourceSha256, 'A compound view does not use its frozen original bytes.');
    const { width, height, orientation } = await sharp(source).metadata();
    assert.deepEqual({ width, height }, view.imageSize, 'The compound labels use a different raster.');
    assert.ok((orientation ?? 1) === 1, 'The compound labels use the original pixel orientation.');
  }
  const candidates = measureCompound(scene, fixture);
  const physical = candidates.filter(candidate => candidate.pass);
  const closest = candidates.toSorted((a, b) => a.issues.length - b.issues.length)[0];
  if (!physical.length) return { pass: false, physical: closest, regions: [] };

  let best;
  for (const candidate of physical) {
    const regions = (fixture.views ?? []).flatMap(view => view.regions.map(region =>
      measureRegion(scene, glb, sources.get(view.sourceSha256), view, region, candidate)));
    const pass = regions.every(region => region.pass);
    const outcome = { pass, physical: candidate, regions };
    if (pass) return outcome;
    if (!best || regions.filter(region => region.pass).length > best.regions.filter(region => region.pass).length)
      best = outcome;
  }
  return best;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, key, revision] = process.argv.slice(2);
  if (!directory || !key || !revision) throw Error('Usage: node --import tsx scripts/acceptance/verify-compound-reference.mjs <fixturesDir> <case> <revisionDir>');
  const readJson = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  const manifest = readJson(await readFile(join(directory, 'manifest.json')));
  const entry = manifest.cases.find(item => item.key === key);
  const readSigned = async (file, sha256) => {
    assert.ok(file && basename(file) === file && /^[0-9a-f]{64}$/u.test(sha256 ?? ''), 'Missing signed fixture file.');
    const bytes = await readFile(join(directory, file));
    assert.equal(hash(bytes), sha256, 'A frozen fixture file changed.');
    return bytes;
  };
  assert.ok(entry?.compoundProof, 'The case has no signed compound proof.');
  const [scene, glb, native, proof, files] = await Promise.all([
    readFile(join(revision, 'scene.json')).then(readJson), readFile(join(revision, 'preview.glb')),
    readFile(join(revision, 'model.b3d')), readSigned(entry.compoundProof, entry.compoundProofSha256),
    Promise.all(entry.files.map(async file => [file.sha256, await readSigned(file.path, file.sha256)])),
  ]);
  const sources = new Map(files);
  const fixture = parseCompoundFixture(proof, [...sources.keys()]);
  const result = await verifyCompoundReference({ scene, glb, native, sources, fixture });
  if (result.pass) result.requirements = verifyReferenceEvidence(scene, entry.expected);
  console.log(JSON.stringify({ ...result, revision, glbSha256: hash(glb), b3dSha256: hash(native) }, null, 2));
  if (!result.pass) process.exitCode = 1;
}
