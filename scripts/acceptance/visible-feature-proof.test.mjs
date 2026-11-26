import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';
import { describeVisibleRegions, verifyVisibleRegionDeclaration, visibleFeatureFixtureSchema } from './visible-feature-fixture.mjs';
import { mullionDatumSha256, rectifyPlanePoint, sourceHomography } from './kitchen-glazing-datum.mjs';
import { verifyReferenceFeatures } from './reference-features.mjs';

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

test('multi-region readback binds every source and blocks each failing mandatory region with real exports',
  { skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(executable) }, async () => {
    const [image, other] = await Promise.all(['#ffffff', '#aa9988'].map(background => sharp({
      create: { width: 800, height: 600, channels: 3, background },
    }).png().toBuffer()));
    const hashes = [sha(image), sha(other)], sources = new Map([[hashes[0], image], [hashes[1], other]]);
    const { camera, ...baseProjection } = fixture.projection;
    const first = { id: 'dimensioned-view', scope: 'Signed drawing', required: true,
      sourceSha256: hashes[0], measurement: 'projection', frame: { kind: 'fixed', camera }, projection: baseProjection };
    const second = { ...first, id: 'frontal-photo', scope: 'Observed visible surface', sourceSha256: hashes[1] };
    const diagnostic = { ...second, id: 'rear-edge', required: false,
      projection: { ...baseProjection, contours: [[[100, 174], [700, 174], [700, 500], [100, 500]]] } };
    const multi = { version: 1, kind: 'multi-region', scope: 'Comparable areas', sourceSha256: hashes[0],
      regions: [first, second, diagnostic] };
    const declared = describeVisibleRegions(multi);
    verifyVisibleRegionDeclaration(multi, declared, hashes);
    assert.throws(() => verifyVisibleRegionDeclaration(multi, declared.slice(0, 2), hashes), /exactly/u);
    assert.throws(() => verifyVisibleRegionDeclaration(multi, declared, hashes.slice(0, 1)), /original attachment/u);
    assert(!visibleFeatureFixtureSchema.safeParse({ ...multi, regions: [first, { ...second, id: first.id }] }).success);
    const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Cabinet', modules: [
      { id: 'case', name: 'Case', width: 600, height: 400, depth: 300, doors: 1 },
    ] }));
    const glb = makeGlb(scene), native = await b3dExport(executable)(scene);
    const result = await verifyVisibleFeatureProof({ fixture: multi, sources, scene, glb, native });
    assert.deepEqual(result.sourceHashes, hashes);
    assert.equal(result.b3dSha256, sha(native));
    assert.equal(result.glbSha256, sha(glb));
    assert.equal(result.pass, true);
    assert.deepEqual(result.regions.map(region => region.pass), [true, true, false]);
    const mustMatch = { ...multi, regions: [first, second, { ...diagnostic, required: true }] };
    assert.equal((await verifyVisibleFeatureProof({ fixture: mustMatch, sources, scene, glb, native })).pass, false);

    const changed = new Map(sources).set(hashes[1], image);
    await assert.rejects(() => verifyVisibleFeatureProof({ fixture: multi, sources: changed }), /original signed image bytes/u);
    const wrongRaster = structuredClone(multi);
    wrongRaster.regions[1].projection.imageSize.width = 799;
    await assert.rejects(() => verifyVisibleFeatureProof({ fixture: wrongRaster, sources }), /different image raster/u);
  });

test('engineering compares projected mullions to the old image datum without substituting the span of the glass', () => {
  const pane = (id, x1, x2) => ({ id, moduleId: 'host', role: 'front', materialId: 'front-glass-graphite-6',
    min: [x1, 15, 0], max: [x2, 385, 6] });
  const scene = { modules: [{ id: 'host', name: 'Host' }], materials: [{ id: 'front-glass-graphite-6', name: 'Glass' }],
    panels: [pane('p1', 80, 178), pane('p2', 222, 376), pane('p3', 424, 570),
      { id: 'casing', moduleId: 'host', role: 'back', min: [0, 0, 300], max: [600, 400, 306] }],
    solids: [{ id: 'sink', role: 'appliance-envelope', name: 'Sink walls', min: [0, 0, 0], max: [10, 10, 10] }],
  };
  const sourceDatum = { version: 1, sourceSha256: sha(source), frontQuad: [[100, 100], [700, 100], [700, 500], [100, 500]],
    legacyQuad: [[110, 100], [720, 100], [720, 500], [110, 500]], markersPx: [[300, 250], [500, 260]] };
  const legacy = sourceHomography(sourceDatum.legacyQuad);
  const feature = { type: 'seams', label: 'Glass joints', axis: 'horizontal', selector: { roles: ['front'], material: 'Glass' },
    fractions: sourceDatum.markersPx.map(point => rectifyPlanePoint(legacy, point)[0]), tolerance: .02 };
  assert.throws(() => verifyReferenceFeatures(scene, [feature]), /шов 1/u);
  const calibrated = { ...feature, sourceDatum, datumSha256: mullionDatumSha256(sourceDatum) };
  const [{ checked }] = verifyReferenceFeatures(scene, [calibrated]);
  assert(checked.pass && checked.marks[0].error < 1e-6);
  assert(Math.abs(checked.marks[0].legacyDirect - feature.fractions[0]) > .02);
  const shifted = structuredClone(scene);
  shifted.panels[0].max[0] += 35;
  shifted.panels[1].min[0] += 35;
  assert.throws(() => verifyReferenceFeatures(shifted, [calibrated]), /шов 1/u);
  const changed = structuredClone(calibrated);
  changed.sourceDatum.legacyQuad[0][0]++;
  assert.throws(() => verifyReferenceFeatures(scene, [changed]), /signed identity/u);
});
