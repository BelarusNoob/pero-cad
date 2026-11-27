import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Triangle, Vector3 } from 'three';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';
import { readAcceptedDimensions, readVisibleFeatureFixture, visibleFeatureFixtureSchema } from './visible-feature-fixture.mjs';
import { firstSurface, verifyRearGrips } from './visible-grip-proof.mjs';
import { verifyRegionSources, verifyVisibleRegions } from './verify-visible-regions.mjs';
import { localProjectionChecks } from './reference-projection.mjs';

export { readVisibleFeatureFixture, visibleFeatureFixtureSchema };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const center = (box, axis) => (box.min[axis] + box.max[axis]) / 2;
const norm = (value, [a, b]) => (value - a) / (b - a);
const axisOf = axis => axis === 'x' ? 0 : 1;
const largest = checks => Math.max(...checks.map(check => check.boundaryFraction));
const within = checks => largest(checks) <= appearanceLimits.boundaryFraction;
const partsOf = scene => [...scene.panels, ...scene.solids ?? []];

function partsInGlb(glb, ids, options = {}) {
  const bounds = new Map(), meshes = options.meshes ? new Map() : undefined;
  for (const { partId, triangle } of readGlbTriangles(glb, options.scene, options.fractions)) {
    if (ids && !ids.has(partId)) continue;
    const box = bounds.get(partId) ?? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const point of triangle) for (let axis = 0; axis < 3; axis++) {
      box.min[axis] = Math.min(box.min[axis], point[axis]);
      box.max[axis] = Math.max(box.max[axis], point[axis]);
    }
    bounds.set(partId, box);
    if (meshes) {
      const items = meshes.get(partId) ?? [];
      items.push(new Triangle(...triangle.map(point => new Vector3(...point))));
      meshes.set(partId, items);
    }
  }
  return { bounds, meshes };
}

function visiblePartition(scene, glb, fixture) {
  const slats = scene.panels.filter(part => part.role === 'partition');
  const rods = (scene.solids ?? []).filter(part => part.role === 'hardware' && part.geometry.kind === 'revolution');
  const leds = (scene.solids ?? []).filter(part => part.role === 'lighting' && part.geometry.kind === 'turned');
  const inserts = (scene.solids ?? []).filter(part => part.role === 'decor' && part.geometry.kind === 'turned');
  const { bounds } = partsInGlb(glb, new Set([...slats, ...rods, ...leds, ...inserts].map(part => part.id)));
  const coordinate = (part, axis) => center(bounds.get(part.id), axis);
  const slatXs = slats.map(part => coordinate(part, 0)).sort((a, b) => a - b);
  const rodXs = rods.map(part => coordinate(part, 0)).sort((a, b) => a - b);
  const marks = [...slatXs.map(x => ['slat', x]), ...rodXs.map(x => ['bead', x])].sort((a, b) => a[1] - b[1]);
  const centres = rodXs.map(x => leds.filter(part => Math.abs(coordinate(part, 0) - x) <= .1)
    .map(part => coordinate(part, 1)).sort((a, b) => b - a));
  const perColumn = rodXs.map(x => [...inserts, ...leds].filter(part => Math.abs(coordinate(part, 0) - x) <= .1).length);
  const heights = [Math.max(...slats.map(part => bounds.get(part.id).max[1])), Math.min(...slats.map(part => bounds.get(part.id).min[1]))];
  const horizontal = fixture.marks.map(([kind, px], i) => {
    const reference = norm(px, fixture.horizontalReferencePx);
    const observed = marks[i]?.[0] === kind ? norm(marks[i][1], [slatXs[0], slatXs.at(-1)]) : Infinity;
    return { kind, reference, observed, boundaryFraction: Math.abs(observed - reference) };
  });
  const vertical = fixture.lightingPx.flatMap((row, i) => row.map((px, j) => {
    const reference = norm(px, fixture.verticalReferencePx), observed = norm(centres[i]?.[j] ?? Infinity, heights);
    return { column: i, reference, observed, boundaryFraction: Math.abs(observed - reference) };
  }));
  const kelvin = leds.map(part => Number(/\b(\d{4})\s*K\b/u.exec(part.name)?.[1]));
  const counts = { slats: slats.length, axes: rods.length, inserts: inserts.length, led: leds.length };
  const pass = Object.entries(counts).every(([key, count]) => fixture.counts[key] === count) && marks.length === fixture.marks.length &&
    perColumn.every(count => count === fixture.counts.perColumn) && kelvin.every(k => k === fixture.kelvin) &&
    centres.length === fixture.lightingPx.length && centres.every((column, i) => column.length === fixture.lightingPx[i].length) &&
    within(horizontal) && within(vertical);
  return { pass, counts, perColumn, kelvin, horizontal, vertical, maxHorizontal: largest(horizontal), maxVertical: largest(vertical) };
}

function visibleSeat(scene, glb, source, fixture) {
  const ids = partsOf(scene).filter(part => fixture.frontRoles.includes(part.role)).map(part => part.id);
  if (!ids.length) return { pass: false, construction: { pass: false }, reason: 'Нет деталей на измеренной передней плоскости.' };
  const foreground = verifyPhotoProjection(glb, { ...fixture.projection, imageSha256: fixture.sourceSha256, partIds: ids }, source, scene);
  const parts = partsOf(scene), hooks = parts.filter(part => part.role === 'hardware' && /крючок|hook/iu.test(part.name));
  const anchors = fixture.surfaceMarks.map(mark => ({ mark, ids: parts.filter(part => mark.name ? mark.name === part.name : mark.roles.includes(part.role)).map(part => part.id) }));
  const closed = partsInGlb(glb, new Set([...ids, ...hooks.map(part => part.id), ...anchors.flatMap(anchor => anchor.ids)])).bounds;
  const projectAxis = (axis, value) => fixture.projection.camera[axis][3] + fixture.projection.camera[axis][axis] * value;
  const visible = anchors.map(({ mark, ids }) => {
    const axis = axisOf(mark.axis), coordinate = Math[mark.face](...ids.map(id => closed.get(id)[mark.face][axis]));
    const observed = Number.isFinite(coordinate) ? projectAxis(axis, coordinate) : null;
    return { id: mark.id, parts: ids, expected: mark.pixel, observed,
      boundaryFraction: observed === null ? Infinity : Math.abs(observed - mark.pixel) / fixture.datumExtentPx };
  });
  const rows = [];
  for (const position of hooks.map(part => [0, 1].map(axis => projectAxis(axis, center(closed.get(part.id), axis)))).sort((a, b) => a[1] - b[1])) {
    const last = rows.at(-1);
    if (last && Math.abs(last[0][1] - position[1]) < 5) last.push(position);
    else rows.push([position]);
  }
  const matched = rows.length === fixture.hookLandmarksPx.length && rows.every((row, i) => row.length === fixture.hookLandmarksPx[i].length);
  const hookPoints = matched ? rows.flatMap((row, y) => row.sort((a, b) => a[0] - b[0]).map((position, x) => {
    const expected = fixture.hookLandmarksPx[y][x];
    return { expected, observed: position, boundaryFraction: Math.hypot(position[0] - expected[0], position[1] - expected[1]) / fixture.datumExtentPx };
  })) : [];
  const motions = (scene.motions ?? []).map(motion => {
    const opened = partsInGlb(glb, new Set(ids), { scene, fractions: new Map([[motion.id, 1]]) }).bounds;
    const moved = ids.map(id => ({ id, dz: opened.get(id).min[2] - closed.get(id).min[2] })).filter(delta => Math.abs(delta.dz) > .03);
    return { id: motion.id, kind: motion.kind, moved, pass: moved.length === 1 && moved[0].dz < -30 };
  });
  const independent = motions.every(motion => motion.pass) && motions.length === ids.length &&
    new Set(motions.flatMap(motion => motion.moved.map(part => part.id))).size === ids.length &&
    Object.entries(fixture.motions).every(([kind, count]) => motions.filter(motion => motion.kind === kind).length === count);
  const controls = localProjectionChecks(foreground);
  const construction = { ...controls, pass: controls.pass && matched && within([...visible, ...hookPoints]) && independent };
  return { pass: foreground.pass && construction.pass, construction, foreground, visible, hookPoints, motions,
    silhouetteIoU: foreground.silhouetteIoU, boundaryFraction: foreground.boundaryFraction, maxHookFraction: largest(hookPoints) };
}

function roundedCabinet(scene, glb, native, source, fixture, measures) {
  const { width, height, depth, originMm: [x, y, z] = [0, 0, 0] } = readAcceptedDimensions(measures);
  const { left, right, bottom } = fixture.frontDatumPx;
  if (right <= left) throw Error('Левая и правая оптические границы переставлены.');
  const span = right - left, scale = span / width;
  const camera = [[scale, 0, 0, left - scale * x], [0, -scale, 0, bottom + scale * y], [0, 0, 0, 1]];
  // The reference ends at the mask above the visible body. Keep those points as distance anchors
  // without scoring the crop boundary as if it were a measured edge of the top panel.
  const photo = verifyPhotoProjection(glb, { ...fixture.projection, imageSha256: fixture.sourceSha256, camera,
    ...(fixture.projection.ignored?.length && { matchEdgesAcrossMask: 'observed-transitions' }) }, source, scene);
  const { bounds, meshes } = partsInGlb(glb, undefined, { meshes: true });
  const full = [...meshes.values()].flat();
  const corners = (scene.solids ?? []).filter(part => part.role === 'front-corner' && part.geometry.kind === 'extrusion')
    .sort((a, b) => a.min[0] - b.min[0]);
  const probes = corners.flatMap((part, side) => {
    const arc = part.geometry.contours.flat().find(segment => segment.type === 'arc');
    if (!arc) return [];
    const radiusMm = Math.hypot(arc.start[0] - arc.center[0], arc.start[1] - arc.center[1]);
    return [.25, .53, .84, 1.12, 1.37].map(theta => {
      const dx = radiusMm * (1 - Math.cos(theta)), u = side === 0 ? x + dx : x + width - dx;
      const expectedZ = z + radiusMm * (1 - Math.sin(theta));
      const residuals = [.12, .47, .89].map(fraction => {
        const hit = firstSurface(meshes.get(part.id), [u, y + height * fraction, z - 20], [0, 0, 1]);
        return hit ? Math.abs(Math.hypot(dx - radiusMm, hit.point.z - z - radiusMm) - radiusMm) : Infinity;
      });
      const cap = firstSurface(full, [u, y + height + 5, expectedZ + 4], [0, -1, 0])?.point.y;
      return { part: part.id, theta, radiusMm, radialResidualsMm: residuals, capY: cap,
        pass: residuals.every(error => error <= .22) && Math.abs(cap - y - height) <= .04 };
    });
  });
  const fronts = scene.panels.filter(part => part.role === 'drawer-front').map(part => bounds.get(part.id)).sort((a, b) => b.max[1] - a.max[1]);
  const extremities = [Math.min(...fronts.map(box => box.min[0])), Math.max(...fronts.map(box => box.max[0]))]
    .map(px => left + (px - x) * scale);
  const bands = extremities.map((observed, i) => ({ observed, expected: fixture.drawerBankX[i], boundaryFraction: Math.abs(observed - fixture.drawerBankX[i]) / span }));
  const above = scene.panels.filter(part => part.role === 'fixed-fascia').map(part => bounds.get(part.id))
    .filter(box => box.min[1] >= (fronts[0]?.max[1] ?? Infinity) && box.min[0] < x + width / 2 && box.max[0] > x + width / 2)
    .sort((a, b) => a.min[1] - b.min[1])[0];
  const gaps = fronts.map((box, i) => {
    const cap = i === 0 ? above?.min[1] : fronts[i - 1].min[1], expected = fixture.drawerGapBandsPx[i];
    const openingMm = cap === undefined ? null : cap - box.max[1];
    const observed = cap === undefined ? null : bottom - ((box.max[1] + cap) / 2 - y) * scale;
    return { expected, observed, openingMm, boundaryFraction: observed === null || !expected ? Infinity :
      Math.max(expected[0] - observed, observed - expected[1], 0) / span };
  });
  const acceptedSize = [width, height, depth], actualSize = scene.bounds.max.map((value, i) => value - scene.bounds.min[i]);
  const validSize = actualSize.every((value, i) => Math.abs(value - acceptedSize[i]) <= .1);
  const grip = verifyRearGrips({ scene, native, meshes, drawerCount: fixture.drawerGapBandsPx.length });
  const local = validSize && corners.length === 2 && probes.length === 10 && probes.every(probe => probe.pass) &&
    fronts.length === fixture.drawerGapBandsPx.length && gaps.every(gap => gap.openingMm >= 20.96) && within([...bands, ...gaps]) && grip.pass;
  const controls = localProjectionChecks(photo);
  const construction = { ...controls, pass: local && controls.pass };
  return { pass: photo.pass && local, construction, photo, silhouetteIoU: photo.silhouetteIoU, boundaryFraction: photo.boundaryFraction,
    acceptedSize, actualSize, bands, gaps, probes, grip, scaleReference: fixture.scaleReference && { ...fixture.scaleReference, effectiveMmPerPx: 1 / scale } };
}

/** Check the final downloaded bytes against versioned independent observations. Network access is unnecessary. */
export async function verifyVisibleFeatureProof({ scene, glb, native, source, sources, fixture: candidate, accepted }) {
  const fixture = visibleFeatureFixtureSchema.parse(candidate);
  source ??= sources?.get(fixture.sourceSha256);
  const sourceSha256 = Buffer.isBuffer(source) && sha(source);
  if (sourceSha256 !== fixture.sourceSha256) throw Error('Байты эталонного изображения отличаются от зафиксированного источника.');
  if (fixture.kind === 'multi-region') await verifyRegionSources(fixture, sources);
  verifyB3dParts(native, scene);
  verifyGlbParts(glb, scene);
  let proof;
  if (fixture.kind === 'multi-region') proof = verifyVisibleRegions({ scene, glb, sources, fixture });
  else if (fixture.kind === 'projection') proof = verifyPhotoProjection(glb, { ...fixture.projection, imageSha256: sourceSha256 }, source, scene);
  else if (fixture.kind === 'partition') proof = visiblePartition(scene, glb, fixture);
  else if (fixture.kind === 'seated-cabinet') proof = visibleSeat(scene, glb, source, fixture);
  else proof = roundedCabinet(scene, glb, native, source, fixture, accepted);
  return { kind: fixture.kind, scope: fixture.scope, limits: appearanceLimits,
    sourceSha256, b3dSha256: sha(native), glbSha256: sha(glb), ...proof,
    construction: proof.construction ?? (fixture.kind === 'projection' ? localProjectionChecks(proof) : { pass: proof.pass }) };
}

const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''));
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [dir, fixturePath, image, card] = process.argv.slice(2);
  if (!dir || !fixturePath || !image) throw Error('Usage: node --import tsx scripts/acceptance/visible-feature-proof.mjs <revisionDir> <fixture.json> <originalImage> [accepted-card.json]');
  const [scene, glb, native, source, fixture, accepted] = await Promise.all([
    readJson(join(dir, 'scene.json')), readFile(join(dir, 'preview.glb')), readFile(join(dir, 'model.b3d')),
    readFile(image), readVisibleFeatureFixture(fixturePath), card ? readJson(card) : undefined,
  ]);
  const result = await verifyVisibleFeatureProof({ scene, glb, native, source, fixture, accepted });
  await writeFile(join(dir, 'visible-feature-proof.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ kind: result.kind, pass: result.pass, silhouetteIoU: result.silhouetteIoU,
    boundaryFraction: result.boundaryFraction, maxHorizontal: result.maxHorizontal, maxVertical: result.maxVertical,
    maxHookFraction: result.maxHookFraction, grip: result.grip?.pass }));
  if (!result.pass) process.exitCode = 1;
}
