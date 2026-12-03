import type { Manifold } from 'manifold-3d';
import type { Matrix4 } from 'three';
import { closedTriangleVolume, closedVolumeIntersection, sameClosedVolume } from './compound-geometry-mesh.js';
import { glbParts, glbTriangles, partMotion, readGlbArtifact, type GlbArtifact, type GlbPart } from './glb-artifact.js';
import type { ProductionChecks, ProductionCheckStatus, ProductionFinding } from './production-checks-types.js';
import type { Scene, ScenePanel, Solid, Vec3 } from './spec.js';

type SourcePart = ScenePanel | Solid;
type Bounds = { min: Vec3; max: Vec3 };
type MeshEntry = { part: GlbPart; triangles: number };
type Geometry = { asset: GlbArtifact; meshes: Map<string, MeshEntry>; unmatched: boolean };
type Body = Bounds & { volume: number; solid: Manifold; origin: Vec3 };
type CheckedPart = Body & { id: string; order: number; fitting: boolean; triangles: number };
type Coverage = ProductionCheckStatus['coverage'];

export type ProductionPairMeasurement = { intersectionMm3: number; firstMm3: number; secondMm3: number };

const maxMetadataBytes = 8 * 1024 * 1024;
const maxGlbNodes = 24_000;
const maxTrianglesPerPart = 16_384;
const maxSceneTriangles = 120_000;
const maxPairScans = 80_000;
const maxBooleanPairs = 256;
const maxBooleanTriangles = 480_000;
const minVolumeMm3 = .001;
const kinds = ['overlap', 'duplicate'] as const;
const axes = [0, 1, 2] as const;

function productionPart(part: SourcePart): boolean {
  return part.moduleId !== 'room-context' && part.role !== 'hardware_proxy' && part.role !== 'appliance-envelope';
}

function readGeometry(scene: Scene, bytes: Buffer, parts: readonly SourcePart[]): Geometry | undefined {
  if (bytes.length < 20 || bytes.readUInt32LE(12) > maxMetadataBytes) return undefined;
  const eligible = new Set(parts.map(part => part.id));
  const incomplete = new Set((scene.importWarnings ?? []).map(warning => warning.partId));
  const known = new Set<string>();
  for (const { id } of [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])]) {
    if (known.has(id)) incomplete.add(id);
    known.add(id);
  }
  try {
    const asset = readGlbArtifact(bytes);
    const rootCount = asset.doc.scenes[asset.doc.scene ?? 0].nodes.length;
    if (asset.doc.nodes.length > maxGlbNodes || rootCount > maxGlbNodes ||
      asset.doc.nodes.reduce((links, node) => links + (node.children?.length ?? 0), rootCount) > maxGlbNodes) return undefined;
    const meshes = new Map<string, MeshEntry>();
    const seen = new Set<string>();
    let unmatched = false;
    for (const part of glbParts(asset)) {
      if (!part.id || !known.has(part.id)) {
        unmatched = true;
        continue;
      }
      if (!eligible.has(part.id) || incomplete.has(part.id)) continue;
      if (seen.has(part.id)) {
        meshes.delete(part.id);
        unmatched = true;
        continue;
      }
      seen.add(part.id);
      let triangles = 0;
      for (const primitive of part.primitives) {
        const count = asset.doc.accessors[primitive.indices ?? primitive.attributes.POSITION]?.count;
        if (!Number.isSafeInteger(count) || count < 3 || count % 3) {
          triangles = 0;
          break;
        }
        triangles += count / 3;
        if (triangles > maxTrianglesPerPart) break;
      }
      if (triangles && triangles <= maxTrianglesPerPart) meshes.set(part.id, { part, triangles });
    }
    return { asset, meshes, unmatched };
  } catch {
    return undefined;
  }
}

function meshBody(geometry: Geometry, entry: MeshEntry, pose?: Matrix4): Body | undefined {
  const positions = new Float32Array(entry.triangles * 9);
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const determinant = entry.part.world.determinant();
  if (!Number.isFinite(determinant) || determinant === 0) return undefined;
  let at = 0;
  let origin: Vec3 | undefined;
  let owned: Manifold | undefined;
  try {
    for (const triangle of glbTriangles(geometry.asset, entry.part, pose)) {
      if (determinant < 0) [triangle[1], triangle[2]] = [triangle[2], triangle[1]];
      origin ??= triangle[0];
      for (const point of triangle) for (const axis of axes) {
        if (at >= positions.length || !Number.isFinite(point[axis]) || Math.abs(point[axis]) > 2_000_000) return undefined;
        // Float32 используется в системе детали, а габариты сохраняют точность координат GLB.
        positions[at++] = point[axis] - origin[axis];
        min[axis] = Math.min(min[axis], point[axis]);
        max[axis] = Math.max(max[axis], point[axis]);
      }
    }
    if (!origin || at !== positions.length || axes.some(axis => min[axis] >= max[axis])) return undefined;
    owned = closedTriangleVolume(positions);
    if (owned === undefined) return undefined;
    const volume = owned.volume();
    if (!(Number.isFinite(volume) && volume > minVolumeMm3)) return undefined;
    const solid = owned;
    owned = undefined;
    return { min, max, solid, volume, origin };
  } catch {
    return undefined;
  } finally {
    owned?.delete();
  }
}

function boxesOverlap(first: Bounds, second: Bounds): boolean {
  return axes.every(axis => first.min[axis] < second.max[axis] && second.min[axis] < first.max[axis]);
}

function measureVolumes(first: Body, second: Body, verifyDuplicate = false) {
  if (!boxesOverlap(first, second)) return { intersectionMm3: 0, duplicate: false };
  const limit = Math.min(first.volume, second.volume);
  let moved: Manifold | undefined;
  try {
    // Булевы операции проходят в системе первой детали. Сдвиг задаётся разностью исходных координат.
    const displacement = second.origin.map((coordinate, axis) => coordinate - first.origin[axis]) as Vec3;
    if (displacement.some(coordinate => coordinate !== 0)) moved = second.solid.translate(displacement);
    const aligned = moved ?? second.solid;
    const volume = closedVolumeIntersection(first.solid, aligned);
    if (volume === undefined || !Number.isFinite(volume) || volume < -minVolumeMm3 ||
      volume > limit + Math.max(minVolumeMm3, limit * 1e-7)) return undefined;
    const intersectionMm3 = volume > minVolumeMm3 ? Math.min(volume, limit) : 0;
    const duplicate = verifyDuplicate && intersectionMm3 > 0
      ? coincident(first, second, aligned, intersectionMm3) : false;
    return { intersectionMm3, duplicate };
  } catch {
    return undefined;
  } finally {
    moved?.delete();
  }
}

/** Удерживает индекс узлов GLB для нескольких измерений в позах из одного снимка. */
export function createProductionPairEvaluator(scene: Scene, glb: Buffer) {
  const geometry = readGeometry(scene, glb, [...scene.panels, ...(scene.solids ?? [])].filter(productionPart));
  return (firstId: string, secondId: string, fractions?: ReadonlyMap<string, number>): ProductionPairMeasurement | undefined => {
    if (!geometry || firstId === secondId) return undefined;
    const first = geometry.meshes.get(firstId), second = geometry.meshes.get(secondId);
    if (!first || !second) return undefined;
    let a: Body | undefined, b: Body | undefined;
    try {
      const poses = fractions?.size ? partMotion(scene, fractions) : undefined;
      a = meshBody(geometry, first, poses?.get(firstId));
      b = meshBody(geometry, second, poses?.get(secondId));
      if (!a || !b) return undefined;
      const measurement = measureVolumes(a, b);
      if (!measurement) return undefined;
      return { intersectionMm3: measurement.intersectionMm3, firstMm3: a.volume, secondMm3: b.volume };
    } catch {
      return undefined;
    } finally {
      a?.solid.delete();
      b?.solid.delete();
    }
  };
}

export function measureProductionPair(
  scene: Scene, glb: Buffer, firstId: string, secondId: string, fractions?: ReadonlyMap<string, number>,
): ProductionPairMeasurement | undefined {
  return createProductionPairEvaluator(scene, glb)(firstId, secondId, fractions);
}

function unavailable(note: string): ProductionChecks {
  return { findings: [], checks: kinds.map(kind => ({ kind, coverage: 'unavailable', examined: 0, note })) };
}

function coincident(first: Body, second: Body, aligned: Manifold, intersection: number): boolean | undefined {
  const error = Math.max(minVolumeMm3, intersection * 1e-7);
  if (first.volume - intersection > error || second.volume - intersection > error ||
    axes.some(axis => Math.abs(first.min[axis] - second.min[axis]) > .00001 ||
      Math.abs(first.max[axis] - second.max[axis]) > .00001)) return false;
  try { return sameClosedVolume(first.solid, aligned); }
  catch { return undefined; }
}

function sweepAxis(parts: readonly Bounds[]): 0 | 1 | 2 {
  const spans = axes.map(axis => {
    let min = Infinity, max = -Infinity, averageSize = 0;
    for (const part of parts) {
      min = Math.min(min, part.min[axis]);
      max = Math.max(max, part.max[axis]);
      averageSize += (part.max[axis] - part.min[axis]) / parts.length;
    }
    return (max - min) / averageSize;
  });
  return axes.reduce((best, axis) => spans[axis] > spans[best] ? axis : best);
}

function compareBodies(parts: CheckedPart[], sharedIncomplete: boolean): ProductionChecks {
  const axis = sweepAxis(parts);
  parts.sort((first, second) => first.min[axis] - second.min[axis] || first.order - second.order);
  const results: { order: [number, number]; finding: ProductionFinding }[] = [];
  let examined = 0, scans = 0, attempts = 0, booleanTriangles = 0;
  let capped = false, missedVolume = false, missedEquality = false, fittings = false;
  pairs:
  for (const [index, first] of parts.entries()) {
    for (let next = index + 1; next < parts.length; next++) {
      const second = parts[next];
      if (second.min[axis] >= first.max[axis]) break;
      if (++scans > maxPairScans) { capped = true; break pairs; }
      if (!boxesOverlap(first, second)) continue;
      booleanTriangles += first.triangles + second.triangles;
      if (++attempts > maxBooleanPairs || booleanTriangles > maxBooleanTriangles) { capped = true; break pairs; }
      const measurement = measureVolumes(first, second, true);
      if (!measurement) { missedVolume = true; continue; }
      examined++;
      const { intersectionMm3: volumeMm3, duplicate } = measurement;
      if (volumeMm3 === 0) continue;
      if (duplicate === undefined) missedEquality = true;
      if (!duplicate && (first.fitting || second.fitting)) {
        fittings = true;
        continue;
      }
      const [a, b] = first.order < second.order ? [first, second] : [second, first];
      results.push({ order: [a.order, b.order], finding: {
        kind: duplicate ? 'duplicate' : 'overlap', severity: 'warning', partIds: [a.id, b.id], volumeMm3,
        message: duplicate ? 'Две детали занимают один и тот же объём.' : 'Объёмы деталей пересекаются.',
      } });
    }
  }
  results.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
  const checks = kinds.map((kind): ProductionCheckStatus => {
    const notes: string[] = [];
    if (sharedIncomplete) notes.push('Для части деталей сетка не замкнута, неполна или превышает предел проверки.');
    if (capped) notes.push('Достигнут предел проверки пар деталей.');
    if (missedVolume || (kind === 'duplicate' && missedEquality)) notes.push('Геометрию части пар не удалось сравнить.');
    if (kind === 'overlap' && fittings) notes.push('Наложения с крепежом оцениваются проверкой посадки.');
    const coverage: Coverage = notes.length ? 'partial' : 'checked';
    return { kind, coverage, examined, ...(notes.length && { note: notes.join(' ') }) };
  });
  return { findings: results.map(result => result.finding), checks };
}

export function checkProductionOverlaps(scene: Scene, glb: Buffer): ProductionChecks {
  const parts = [...scene.panels, ...(scene.solids ?? [])].filter(productionPart);
  if (!parts.length) return unavailable(scene.previewParts?.some(part => part.source !== 'b3d' && part.primitive !== 'lines')
    ? 'Для геометрии просмотра SketchUp нет подтверждённых производственных объёмов.'
    : 'В модели нет деталей с производственной геометрией.');
  const geometry = readGeometry(scene, glb, parts);
  if (!geometry) return unavailable('Сохранённые сетки модели недоступны для проверки объёмов.');
  const bodies: CheckedPart[] = [];
  let remaining = maxSceneTriangles;
  let incomplete = geometry.unmatched || Boolean(scene.unresolvedB3dSectionFill || scene.unresolvedB3dSweepBodies ||
    scene.previewParts?.some(part => part.primitive !== 'lines'));
  try {
    for (const [order, part] of parts.entries()) {
      const entry = geometry.meshes.get(part.id);
      if (!entry || entry.triangles > remaining) { incomplete = true; continue; }
      remaining -= entry.triangles;
      const body = meshBody(geometry, entry);
      if (!body) { incomplete = true; continue; }
      bodies.push({ ...body, id: part.id, order, triangles: entry.triangles,
        fitting: part.role === 'hardware' || part.role === 'fastener' });
    }
    if (!bodies.length) return unavailable('Ни у одной детали не подтверждён замкнутый объём в пределах проверки.');
    return compareBodies(bodies, incomplete);
  } finally {
    for (const { solid } of bodies) solid.delete();
  }
}
