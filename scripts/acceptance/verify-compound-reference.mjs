import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { readCompoundContactSurfaces, readOccupiedCompoundBox } from '../../packages/web-model/src/compound-geometry-mesh.ts';
import { readGlbArtifact, readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';
import { cameraInScene, measureCompound, parseCompoundConstruction, parseCompoundFixture } from './compound-fixture.mjs';
import { verifyReferenceEvidence } from './reference-evidence.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function assemblyPartIds(scene, assemblyIds, alignment) {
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
  const partIds = assemblies && assemblyPartIds(scene, assemblies, alignment);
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

function orientedBounds(part, { yaw }) {
  return {
    id: part.id,
    min: yaw.map(([axis, sign]) => sign * (sign > 0 ? part.min[axis] : part.max[axis])),
    max: yaw.map(([axis, sign]) => sign * (sign > 0 ? part.max[axis] : part.min[axis])),
  };
}

function bearingContact(scene, alignment, check, contactSurface) {
  const from = new Set(assemblyPartIds(scene, [check.from], alignment));
  const to = new Set(assemblyPartIds(scene, [check.to], alignment));
  const parts = [...scene.panels, ...scene.solids ?? []].map(part => orientedBounds(part, alignment));
  const lower = parts.filter(part => from.has(part.id));
  const upper = parts.filter(part => to.has(part.id));
  const axis = 'xyz'.indexOf(check.axis ?? 'y');
  const crossAxes = [0, 1, 2].filter(i => i !== axis);
  const [sourceAxis, sign] = alignment.yaw[axis];
  function touches(a, b) {
    return a.id !== b.id && Math.abs(b.min[axis] - a.max[axis]) <= .5 &&
      crossAxes.every(i => Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i]) > .5) &&
      contactSurface(a.id, b.id, sourceAxis, sign) >= .25;
  }
  const linked = [];
  for (const a of lower) for (const b of upper) {
    if (check.intermediate) {
      for (const part of parts) {
        if (!from.has(part.id) && !to.has(part.id) && touches(a, part) && touches(part, b))
          linked.push([a.id, part.id, b.id]);
      }
    } else if (touches(a, b)) linked.push([a.id, b.id]);
  }
  return { pass: linked.length > 0, linked };
}

function sectionPoints(triangle, axis, position) {
  return triangle.flatMap((a, i) => {
    const b = triangle[(i + 1) % 3];
    if ((a[axis] > position) === (b[axis] > position)) return [];
    const fraction = (position - a[axis]) / (b[axis] - a[axis]);
    return [a.map((value, j) => value + (b[j] - value) * fraction)];
  });
}

function supportSection(scene, glb, alignment, check) {
  const ids = new Set(assemblyPartIds(scene, [check.assembly], alignment));
  const parts = [...scene.panels, ...scene.solids ?? []].filter(part => ids.has(part.id));
  const bottom = Math.min(...parts.map(part => part.min[1])), top = Math.max(...parts.map(part => part.max[1]));
  const crossAxis = alignment.yaw[2];
  const triangles = [...readGlbTriangles(glb, scene, undefined, ids)].map(({ triangle }) => triangle);
  const samples = check.fractions.map(fraction => {
    const y = bottom + fraction * (top - bottom);
    const intervals = [];
    for (const triangle of triangles) {
      const intersections = sectionPoints(triangle, 1, y).map(point => crossAxis[1] * point[crossAxis[0]]);
      if (intersections.length === 2) intervals.push(intersections.sort((a, b) => a - b));
    }
    const bands = [];
    for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
      const previous = bands.at(-1);
      if (previous && start <= previous[1] + .25) previous[1] = Math.max(previous[1], end);
      else bands.push([start, end]);
    }
    const gaps = bands.slice(1).map(([start], i) => start - bands[i][1]);
    return { fraction, y, bands, gaps,
      pass: bands.length === check.bands && bands.every(([a, b]) => b - a > .25) && gaps.every(gap => gap >= check.minGapMm) };
  });
  return { pass: samples.every(sample => sample.pass), samples };
}

function diagonalBrace(scene, glb, alignment, check) {
  const members = keys => new Set(alignment.assemblies.filter(member => keys.includes(member.id)).flatMap(member => member.partIds));
  const from = members([check.from]), to = members(check.to);
  const inventory = [...scene.panels, ...scene.solids ?? []].map(part => orientedBounds(part, alignment));
  const bounds = inventory.filter(part => from.has(part.id) || to.has(part.id));
  const candidates = inventory.filter(({ id, min, max }) => !from.has(id) && !to.has(id) &&
    max[0] - min[0] >= check.spanMm[0] && max[0] - min[0] <= check.spanMm[1] &&
    max[1] - min[1] >= check.minimumRiseMm);
  const meshes = new Map(candidates.map(part => [part.id, []]));
  for (const { partId, triangle } of readGlbTriangles(glb, scene, undefined, new Set(meshes.keys())))
    meshes.get(partId).push(triangle.map(point => alignment.yaw.map(([axis, sign]) => sign * point[axis])));
  const span = (vertices, axis) => [Math.min(...vertices.map(point => point[axis])),
    Math.max(...vertices.map(point => point[axis]))];
  const mid = ([min, max]) => (min + max) / 2;
  const touch = (ids, point) => bounds.filter(part => ids.has(part.id) &&
    point.every((value, i) => value >= part.min[i] - check.jointToleranceMm && value <= part.max[i] + check.jointToleranceMm));
  const braces = [];
  for (const { id, min, max } of candidates) {
    const triangles = meshes.get(id), length = max[0] - min[0];
    const samples = [.02, .25, .5, .75, .98].map(fraction => {
      const x = min[0] + fraction * length;
      const points = triangles.flatMap(triangle => sectionPoints(triangle, 0, x));
      const vertical = span(points, 1), depth = span(points, 2);
      return { x, y: mid(vertical), z: mid(depth),
        pass: points.length > 0 && vertical[1] - vertical[0] <= check.maximumSectionMm && depth[1] - depth[0] <= check.maximumSectionMm };
    });
    if (!samples.every((sample, i) => sample.pass && (!i || sample.y > samples[i - 1].y))) continue;
    const first = samples[0], last = samples.at(-1);
    if (last.y - first.y < check.minimumRiseMm) continue;
    const low = touch(from, [min[0], first.y, first.z]), high = touch(to, [max[0], last.y, last.z]);
    if (low.length && high.length) braces.push({ id, length, rise: last.y - first.y, from: low.map(part => part.id),
      to: high.map(part => part.id), samples });
  }
  return { pass: braces.length > 0, braces };
}

const physicalToleranceMm = .1;

function underframeMeshes(glb, { yaw, origin }) {
  const meshes = new Map();
  for (const { partId, triangle } of readGlbTriangles(glb)) {
    let mesh = meshes.get(partId);
    if (!mesh) {
      mesh = { id: partId, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], triangles: [] };
      meshes.set(partId, mesh);
    }
    const vertices = triangle.map(point => yaw.map(([axis, sign], i) => sign * point[axis] - origin[i]));
    mesh.triangles.push(vertices);
    for (const point of vertices) for (const [axis, coordinate] of point.entries()) {
      mesh.min[axis] = Math.min(mesh.min[axis], coordinate);
      mesh.max[axis] = Math.max(mesh.max[axis], coordinate);
    }
  }
  return meshes;
}

function horizontalFootprint(mesh, y) {
  const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
  let areaMm2 = 0;
  for (const triangle of mesh.triangles) {
    if (!triangle.every(point => Math.abs(point[1] - y) <= physicalToleranceMm)) continue;
    const [[ax, , az], [bx, , bz], [cx, , cz]] = triangle;
    const area = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) / 2;
    if (area <= 1e-8) continue;
    areaMm2 += area;
    for (const [x, , z] of triangle) {
      min[0] = Math.min(min[0], x); min[1] = Math.min(min[1], z);
      max[0] = Math.max(max[0], x); max[1] = Math.max(max[1], z);
    }
  }
  return areaMm2 > 0 ? { areaMm2, min, max } : undefined;
}

function footprintGap(a, b, axis) {
  return Math.max(a.min[axis] - b.max[axis], b.min[axis] - a.max[axis]);
}

function entersWorktop(leg, top) {
  const underside = top.min[1];
  if (leg.min[1] >= underside || leg.max[1] <= underside + physicalToleranceMm) return false;
  return leg.triangles.some(triangle => {
    const section = sectionPoints(triangle, 1, underside);
    return section.length === 2 && [0, 2].every(axis =>
      Math.min(Math.max(...section.map(point => point[axis])), top.max[axis]) >
      Math.max(Math.min(...section.map(point => point[axis])), top.min[axis]) - physicalToleranceMm);
  });
}

function deskUnderframe(scene, glb, alignment, check, contactSurface, occupiedBox) {
  const meshes = underframeMeshes(glb, alignment);
  const parts = [...scene.panels, ...scene.solids ?? []];
  const groupIds = id => alignment.assemblies.find(member => member.id === id).partIds;
  const byRole = role => parts.filter(part => part.role === role).map(part => part.id);
  const topIds = groupIds(check.worktop), ribIds = groupIds(check.rib);
  const ribRole = byRole('stiffening-rib');
  const lower = byRole('floor-support'), upper = byRole('upper-support');
  const panel = topIds.length === 1 ? meshes.get(topIds[0]) : undefined;
  const selectedRib = ribIds.filter(id => ribRole.includes(id));
  const rib = meshes.get(selectedRib.length === 1 ? selectedRib[0] : ribIds.length === 1 ? ribIds[0] : undefined);
  const area = check.minimumContactAreaMm2;
  const contact = (a, b) => contactSurface(a, b, 1, 1);
  const problems = [];
  if (!panel || !topIds.every(id => byRole('countertop').includes(id))) problems.push('worktop');
  if (selectedRib.length !== 1 || ribRole.length !== 1) problems.push('distinct-stiffening-rib');
  if (lower.length !== 2 || check.lower && !lower.every(id => groupIds(check.lower).includes(id)))
    problems.push('two-lower-members');
  if (upper.length !== 2 || check.upper && !upper.every(id => groupIds(check.upper).includes(id)))
    problems.push('two-upper-members');
  const cores = byRole('worktop-core');
  const roles = new Map(parts.map(part => [part.id, part.role]));
  const labels = Map.groupBy(readGlbArtifact(glb).doc.nodes.filter(node => node.mesh !== undefined), node => node.extras?.partId);
  if ([...topIds, ...selectedRib, ...lower, ...upper, ...cores].some(id =>
    labels.get(id)?.length !== 1 || labels.get(id)[0].extras?.role !== roles.get(id))) problems.push('artifact-part-roles');
  if (!panel || !rib) return { pass: false, problems, worktop: panel?.id, rib: rib?.id, lower, upper };

  const midpoint = mesh => (mesh.min[2] + mesh.max[2]) / 2;
  const depthMm = panel.max[2] - panel.min[2], centerOffsetMm = midpoint(rib) - midpoint(panel);
  const centerOffsetFraction = Math.abs(centerOffsetMm) / depthMm;
  const spans = rib.max.map((value, axis) => value - rib.min[axis]);
  if (!(spans[0] > spans[1] && spans[1] > spans[2] && centerOffsetFraction <= check.ribCenterToleranceFraction))
    problems.push('longitudinal-rib-at-mid-depth');

  const coreBearings = cores.map(id => ({ id, areaMm2: contact(id, panel.id) }));
  if (coreBearings.some(item => item.areaMm2 < area)) problems.push('core-to-worktop-bearing');
  const underTop = [panel, ...coreBearings.filter(item => item.areaMm2 >= area).map(item => meshes.get(item.id))];
  const lowerMembers = lower.map(id => ({
    id, ground: horizontalFootprint(meshes.get(id), 0), ribAreaMm2: contact(id, rib.id),
  }));
  if (lowerMembers.some(item => !item.ground || item.ground.areaMm2 < area ||
     Math.abs(meshes.get(item.id).min[1]) > physicalToleranceMm || item.ribAreaMm2 < area))
    problems.push('ground-to-rib-contacts');
  const groundPads = lowerMembers.flatMap(item => item.ground ? [item.ground] : []);
  const twoFeetGapMm = groundPads.length === 2 ? footprintGap(...groundPads, 1) : undefined;
  if (!(twoFeetGapMm > physicalToleranceMm)) problems.push('separate-floor-pads');

  const upperMembers = upper.map(id => {
    const mesh = meshes.get(id);
    return { id, ribAreaMm2: contact(rib.id, id), pad: horizontalFootprint(mesh, mesh.max[1]),
      above: underTop.map(target => ({ id: target.id, areaMm2: contact(id, target.id) }))
        .filter(bearing => bearing.areaMm2 >= area) };
  });
  if (upperMembers.some(item => item.ribAreaMm2 < area || !item.above.length))
    problems.push('rib-to-upper-to-worktop-contacts');
  const upperPads = upperMembers.flatMap(item => item.pad ? [item.pad] : []);
  if (upperPads.length !== 2 || [0, 1].every(axis => footprintGap(...upperPads, axis) < -physicalToleranceMm))
    problems.push('separate-upper-pads');

  const bypasses = [];
  const grounded = [...meshes.values()].filter(mesh => Math.abs(mesh.min[1]) <= physicalToleranceMm);
  for (const body of [...grounded, rib]) for (const target of underTop) {
    if (body.id === target.id) continue;
    const areaMm2 = contact(body.id, target.id);
    if (areaMm2 > 1e-6 || entersWorktop(body, target)) bypasses.push({ from: body.id, to: target.id, areaMm2 });
  }
  if (bypasses.length) problems.push('ground-or-rib-direct-to-worktop');

  const extension = check.ribExtension && groupIds(check.ribExtension).map(id => {
    const mesh = meshes.get(id);
    const [axis, sign] = alignment.yaw[0];
    const areaMm2 = contactSurface(rib.id, id, axis, sign);
    return { id, centerOffsetMm: midpoint(mesh) - midpoint(panel), areaMm2 };
  });
  let right;
  if (check.cabinet) {
    const bearing = byRole('right-bearing'), continuation = byRole('stiffening-rib-extension');
    const [axis, sign] = alignment.yaw[0];
    const side = (a, b) => contactSurface(a, b, axis, sign);
    const tail = continuation[0] ?? rib.id;
    right = { bearing: bearing[0],
      baseAreaMm2: Math.max(0, ...assemblyPartIds(scene, [check.cabinet], alignment).map(id => contact(id, bearing[0]))),
      topAreaMm2: Math.max(0, ...underTop.map(target => contact(bearing[0], target.id))),
      sideAreaMm2: side(tail, bearing[0]),
      extensionAreaMm2: continuation.length === 1 ? side(rib.id, tail) : undefined };
    if (bearing.length !== 1 || continuation.length > 1 || [right.baseAreaMm2, right.topAreaMm2, right.sideAreaMm2,
      right.extensionAreaMm2 ?? area].some(value => value < area)) problems.push('cabinet-to-worktop-bearing');
  }
  let hollow;
  if (check.hollowRib) {
    const stock = parts.find(part => part.id === rib.id);
    const inside = { min: stock.min.map((value, axis) => value + (stock.max[axis] - value) * .42),
      max: stock.min.map((value, axis) => value + (stock.max[axis] - value) * .58) };
    hollow = stock.geometry?.kind === 'extrusion' && stock.geometry.contours.length === 2 && !occupiedBox(inside, [rib.id]).length;
    if (!hollow) problems.push('hollow-rib-section');
  }
  return { pass: problems.length === 0, problems, worktop: panel.id, rib: rib.id, centerOffsetMm, centerOffsetFraction,
    lowerMembers, upperMembers, twoFeetGapMm, coreBearings, bypasses, ...(extension && { extension }),
    ...(right && { right }), ...(hollow !== undefined && { hollow }) };
}

export async function verifyCompoundReference({ scene, glb, native, sources, fixture, compoundConstruction, outlineDiagnostics = false }) {
  verifyB3dParts(native, scene);
  verifyGlbParts(glb, scene);
  for (const view of fixture.views ?? []) {
    const source = sources.get(view.sourceSha256);
    assert.ok(source && hash(source) === view.sourceSha256, 'A compound view does not use its frozen original bytes.');
    const { width, height, orientation } = await sharp(source).metadata();
    assert.deepEqual({ width, height }, view.imageSize, 'The compound labels use a different raster.');
    assert.ok((orientation ?? 1) === 1, 'The compound labels use the original pixel orientation.');
  }
  const criteria = parseCompoundConstruction(compoundConstruction, fixture);
  const contactSurface = criteria.some(check => check.type === 'bearing-contact' || check.type === 'desk-underframe')
    ? readCompoundContactSurfaces(scene, glb) : undefined;
  const occupiedBox = criteria.some(check => check.type === 'desk-underframe') ? readOccupiedCompoundBox(scene, glb) : undefined;
  const candidates = measureCompound(scene, fixture, { occupiedBox }).map(physical => {
    const constructionChecks = physical.pass ? criteria.map(check => {
      let measured;
      switch (check.type) {
        case 'bearing-contact': measured = bearingContact(scene, physical, check, contactSurface); break;
        case 'support-section': measured = supportSection(scene, glb, physical, check); break;
        case 'diagonal-brace': measured = diagonalBrace(scene, glb, physical, check); break;
        case 'desk-underframe': measured = deskUnderframe(scene, glb, physical, check, contactSurface, occupiedBox); break;
      }
      return { id: check.id, type: check.type, ...measured };
    }) : [];
    return { policy: 'construction', pass: physical.pass && constructionChecks.every(check => check.pass), physical, constructionChecks };
  });
  const result = candidates.find(candidate => candidate.pass) ?? candidates.toSorted((a, b) =>
    a.physical.issues.length - b.physical.issues.length ||
      a.constructionChecks.filter(check => !check.pass).length - b.constructionChecks.filter(check => !check.pass).length)[0];
  const { physical } = result;
  if (outlineDiagnostics && physical.pass && fixture.views?.length) {
    const regions = fixture.views.flatMap(view => view.regions.map(region => {
      try {
        return measureRegion(scene, glb, sources.get(view.sourceSha256), view, region, physical);
      } catch (error) {
        return { id: region.id, sourceSha256: view.sourceSha256, pass: false,
          reason: error instanceof Error ? error.message : String(error) };
      }
    }));
    result.outlines = { diagnosticOnly: true, regions };
  }
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, key, revision, flag] = process.argv.slice(2);
  if (!directory || !key || !revision || flag !== undefined && flag !== '--outlines')
    throw Error('Usage: node --import tsx scripts/acceptance/verify-compound-reference.mjs <fixturesDir> <case> <revisionDir> [--outlines]');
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
  const result = await verifyCompoundReference({ scene, glb, native, sources, fixture, compoundConstruction: entry.compoundConstruction,
    outlineDiagnostics: flag === '--outlines' });
  if (result.pass) result.requirements = verifyReferenceEvidence(scene, entry.expected);
  console.log(JSON.stringify({ ...result, revision, glbSha256: hash(glb), b3dSha256: hash(native) }, null, 2));
  if (!result.pass) process.exitCode = 1;
}
