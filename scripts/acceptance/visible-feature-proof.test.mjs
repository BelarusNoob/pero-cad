import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { visibleFeatureFixtureSchema } from './visible-feature-fixture.mjs';

register();
const { verifyVisibleFeatureProof } = await import('./visible-feature-proof.mjs');
const { compileScene } = await import('../../packages/web-model/src/scene.ts');
const { makeGlb } = await import('../../packages/web-model/src/glb.ts');
const { webSpecSchema } = await import('../../packages/web-model/src/spec.ts');
const { b3dExport } = await import('../../apps/api/src/web/export.ts');
const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));

const source = Buffer.from('independent source evidence');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = {
  version: 1, kind: 'projection', sourceSha256: sha(source), scope: 'Observed frontal extent.',
  projection: {
    imageSize: { width: 800, height: 600 }, fitLongSide: 800, checkLongSide: 720,
    camera: [[1, 0, 0, 100], [0, -1, 0, 500], [0, 0, 0, 1]], fitLandmarkIds: ['top-left'],
    contours: [[[100, 100], [700, 100], [700, 500], [100, 500]]],
    heldOut: [{ id: 'middle', imagePx: [400, 100] }],
  },
};

test('visible references are typed, versioned, and cannot substitute weaker limits', () => {
  assert.equal(visibleFeatureFixtureSchema.parse(fixture).kind, 'projection');
  for (const invalid of [{ ...fixture, version: 2 }, { ...fixture, kind: 'ignored' }, { ...fixture, limits: { boundaryFraction: .08 } },
    { ...fixture, projection: { ...fixture.projection, camera: [[1, 0, 0]] } }]) {
    assert.equal(visibleFeatureFixtureSchema.safeParse(invalid).success, false);
  }
});

test('the verifier rejects changed independent source bytes before reading the CAD artifacts', async () => {
  await assert.rejects(() => verifyVisibleFeatureProof({ fixture, source: Buffer.from('substitute source') }), /Байты эталонного изображения/u);
});

test('real B3D and GLB must match the documented shape, and bounds of a widened cabinet do not calibrate its camera',
  { skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(executable) }, async () => {
    const run = async width => {
      const spec = webSpecSchema.parse({ version: 1, name: 'Cabinet', modules: [
        { id: 'case', name: 'Case', width, height: 400, depth: 300, doors: 1 },
      ] });
      const scene = compileScene(spec), glb = makeGlb(scene), native = await b3dExport(executable)(scene);
      return verifyVisibleFeatureProof({ fixture, source, scene, glb, native });
    };
    const correct = await run(600), changed = await run(610);
    assert(correct.pass && correct.sourceSha256 === fixture.sourceSha256 && /^[a-f0-9]{64}$/u.test(correct.b3dSha256));
    assert(!changed.pass && changed.silhouetteIoU > .95 && changed.boundaryFraction > .01);
  });
