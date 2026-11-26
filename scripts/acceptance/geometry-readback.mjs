import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';

const manifestPath = process.argv[2];
if (!manifestPath) throw Error('Usage: node --import tsx scripts/acceptance/geometry-readback.mjs <manifest.json>');
const json = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const manifest = await json(manifestPath);
const base = dirname(resolve(manifestPath));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const results = [];
for (const entry of manifest.cases) {
  const started = performance.now(), result = { id: entry.id };
  try {
    const [scene, native, glb] = await Promise.all([
      json(resolve(base, entry.scene)), readFile(resolve(base, entry.b3d)), readFile(resolve(base, entry.glb)),
    ]);
    if (entry.b3dSha256 && sha(native) !== entry.b3dSha256 || entry.glbSha256 && sha(glb) !== entry.glbSha256)
      throw Error('The file bytes are not the expected published revision.');
    verifyB3dParts(native, scene);
    verifyGlbParts(glb, scene, { legacyMaterialNames: entry.legacyGlb === true });
    result.native = { sha256: sha(native), bytes: native.length };
    result.glb = { sha256: sha(glb), bytes: glb.length };
    result.partCount = scene.panels.length + (scene.solids?.length ?? 0);
    result.dimensionsMm = scene.bounds.max.map((value, axis) => value - scene.bounds.min[axis]);
    if (entry.poses?.length) {
      result.poses = entry.poses.map(pose => {
        const points = readGlbTriangles(glb, scene, new Map(Object.entries(pose.motions)));
        const bounds = new Map();
        for (const { partId, triangle } of points) {
          if (!pose.parts.includes(partId)) continue;
          const extent = bounds.get(partId) ?? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
          for (const point of triangle) for (let i = 0; i < 3; i++) {
            extent.min[i] = Math.min(extent.min[i], point[i]);
            extent.max[i] = Math.max(extent.max[i], point[i]);
          }
          bounds.set(partId, extent);
        }
        return { name: pose.name, parts: Object.fromEntries(bounds) };
      });
    }
    if (entry.photo) {
      const [source, reference] = await Promise.all([
        readFile(resolve(base, entry.photo.source)), json(resolve(base, entry.photo.reference)),
      ]);
      result.sourceSha256 = sha(source);
      result.photo = verifyPhotoProjection(glb, reference, source, scene);
    }
    result.pass = result.photo?.pass ?? true;
  } catch (error) {
    result.pass = false;
    result.error = error.message;
  }
  result.elapsedMs = Math.round(performance.now() - started);
  results.push(result);
}
console.log(JSON.stringify({ results }, null, 2));
if (results.some(result => !result.pass)) process.exitCode = 1;
