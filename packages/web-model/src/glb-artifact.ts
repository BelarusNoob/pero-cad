import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Scene, Vec3 } from './spec.js';

type Accessor = { type: string; componentType: number; count: number; bufferView: number; byteOffset?: number; min?: number[]; max?: number[] };
type BufferView = { byteOffset?: number; byteLength: number; byteStride?: number; buffer: number };
export type GlbPrimitive = { mode?: number; material: number; attributes: { POSITION: number }; indices?: number };
type Wire = {
  asset: { version: string }; scene?: number; scenes: { nodes: number[] }[]; buffers: { byteLength: number }[];
  nodes: { mesh?: number; children?: number[]; extras?: { partId?: string; materialId?: string };
    translation?: Vec3; rotation?: [number, number, number, number]; scale?: Vec3; matrix?: number[] }[];
  meshes: { primitives: GlbPrimitive[] }[]; materials: { name?: string; extras?: { materialId?: string; edgeBand?: boolean;
    panelLayers?: {core:string;front:string;back:string} };
    pbrMetallicRoughness?: { baseColorFactor?: number[]; baseColorTexture?: { index: number }; roughnessFactor?: number } }[];
  accessors: Accessor[]; bufferViews: BufferView[];
  textures?:{source:number}[];
  images?:{bufferView:number;mimeType:'image/png'|'image/jpeg';name?:string}[];
};
export type WorldTriangle = [Vec3, Vec3, Vec3];
export type GlbPart = { id: string | undefined; materialId: string | undefined; world: Matrix4; primitives: GlbPrimitive[] };

export function badGlb(detail?: string): never {
  throw Error('Детали сохранённого GLB расходятся с CAD-моделью.' + (detail ? ' ' + detail : ''));
}

export function readGlbArtifact(bytes: Buffer) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' ||
      bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length ||
      bytes.toString('ascii', 16, 20) !== 'JSON') return badGlb();
  const jsonEnd = 20 + bytes.readUInt32LE(12), start = jsonEnd + 8;
  if (jsonEnd > bytes.length) return badGlb();
  const doc = JSON.parse(bytes.toString('utf8', 20, jsonEnd)) as Wire;
  if (doc?.asset?.version !== '2.0') return badGlb();
  if (jsonEnd === bytes.length) {
    if (!doc.scenes?.[doc.scene ?? 0] || doc.scenes.some(scene => scene.nodes?.length) ||
      doc.buffers?.length || doc.nodes?.length || doc.meshes?.length || doc.accessors?.length || doc.bufferViews?.length) {
      return badGlb();
    }
    return { doc: { ...doc, scenes: doc.scenes.map(scene => ({ ...scene, nodes: [] })),
      buffers: [], nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [] }, bytes, start: jsonEnd };
  }
  if (start > bytes.length || bytes.toString('latin1', jsonEnd + 4, start) !== 'BIN\0' ||
      start + bytes.readUInt32LE(jsonEnd) !== bytes.length) return badGlb();
  if (doc.buffers?.length !== 1 ||
      doc.buffers[0].byteLength > bytes.length - start) return badGlb();
  return { doc, bytes, start };
}
export type GlbArtifact = ReturnType<typeof readGlbArtifact>;

export function* glbParts({ doc }: GlbArtifact): Generator<GlbPart> {
  const visited = new Set<number>();
  const pending = doc.scenes[doc.scene ?? 0].nodes.map(index => ({ index, parent: new Matrix4() }));
  while (pending.length) {
    const { index, parent } = pending.pop()!;
    const node = doc.nodes[index];
    if (!node || visited.has(index)) return badGlb();
    visited.add(index);
    const world = node.matrix ? new Matrix4().fromArray(node.matrix) : new Matrix4().compose(
      new Vector3(...(node.translation ?? [0, 0, 0])), new Quaternion(...(node.rotation ?? [0, 0, 0, 1])),
      new Vector3(...(node.scale ?? [1, 1, 1])),
    );
    if (world.elements.some(value => !Number.isFinite(value))) return badGlb();
    world.premultiply(parent);
    for (const index of node.children ?? []) pending.push({ index, parent: world });
    if (node.mesh === undefined) continue;
    const primitives = doc.meshes[node.mesh]?.primitives;
    if (!primitives?.length) return badGlb();
    yield { id: node.extras?.partId, materialId: node.extras?.materialId, world, primitives };
  }
}

export function accessorLayout(asset: GlbArtifact, index: number, width: number) {
  const entry = asset.doc.accessors[index], view = entry && asset.doc.bufferViews[entry.bufferView];
  const offset = view?.byteOffset ?? 0, within = entry?.byteOffset ?? 0, stride = view?.byteStride ?? width;
  if (!view || view.buffer !== 0 || !Number.isSafeInteger(entry.count) || entry.count < 1 ||
      !Number.isSafeInteger(offset) || !Number.isSafeInteger(within) || !Number.isSafeInteger(stride) ||
      offset < 0 || within < 0 || stride < width ||
      offset + view.byteLength > asset.doc.buffers[0].byteLength ||
      within + (entry.count - 1) * stride + width > view.byteLength) return badGlb();
  return { entry, at: asset.start + offset + within, stride };
}

export function* glbTriangles(asset: GlbArtifact, part: GlbPart, after?: Matrix4): Generator<WorldTriangle> {
  const worldMm = new Matrix4().makeScale(1000, 1000, 1000).multiply(part.world);
  if (after) worldMm.premultiply(after);
  const vertices = new Vector3();
  for (const primitive of part.primitives) {
    const position = accessorLayout(asset, primitive.attributes.POSITION, 12);
    if ((primitive.mode ?? 4) !== 4 || position.entry.type !== 'VEC3' || position.entry.componentType !== 5126)
      return badGlb('Некорректная сетка.');
    let indices: ReturnType<typeof accessorLayout> | undefined, width = 0;
    if (primitive.indices !== undefined) {
      const entry = asset.doc.accessors[primitive.indices];
      width = entry?.componentType === 5121 ? 1 : entry?.componentType === 5123 ? 2 : entry?.componentType === 5125 ? 4 : 0;
      if (!width || entry.type !== 'SCALAR') return badGlb('Некорректный индекс вершины.');
      indices = accessorLayout(asset, primitive.indices, width);
    }
    const count = indices?.entry.count ?? position.entry.count;
    if (count % 3) return badGlb('Некорректное число вершин.');
    function vertex(i: number): Vec3 {
      const index = indices ? asset.bytes.readUIntLE(indices.at + i * indices.stride, width) : i;
      if (index >= position.entry.count) return badGlb('Индекс выходит за сетку.');
      const offset = position.at + index * position.stride;
      vertices.set(asset.bytes.readFloatLE(offset), asset.bytes.readFloatLE(offset + 4), asset.bytes.readFloatLE(offset + 8));
      return vertices.applyMatrix4(worldMm).toArray();
    }
    for (let i = 0; i < count; i += 3) yield [vertex(i), vertex(i + 1), vertex(i + 2)];
  }
}

export function partMotion(scene: Scene, fractions: ReadonlyMap<string, number>) {
  const result = new Map<string, Matrix4>();
  for (const motion of scene.motions ?? []) {
    const fraction = fractions.get(motion.id) ?? motion.base;
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) badGlb('Некорректная доля открывания.');
    const progress = fraction - motion.base;
    for (const track of motion.tracks) {
      let offset: Matrix4;
      if (track.type === 'slide') offset = new Matrix4().makeTranslation(
        track.offset[0] * progress, track.offset[1] * progress, track.offset[2] * progress);
      else {
        const pivot = new Vector3(...track.pivot);
        offset = new Matrix4().makeRotationAxis(new Vector3(...track.axis).normalize(), track.angleDegrees * Math.PI / 180 * progress)
          .multiply(new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z)).premultiply(new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z));
      }
      for (const id of track.partIds) {
        if (result.has(id)) badGlb('Повторная траектория детали ' + id + '.');
        result.set(id, offset);
      }
    }
  }
  return result;
}

/** Reads actual meshes in millimetres, with the same open/closed datum as the viewer. */
export function* readGlbTriangles(bytes: Buffer, scene?: Scene, fractions: ReadonlyMap<string, number> = new Map(), partIds?: ReadonlySet<string>) {
  const asset = readGlbArtifact(bytes);
  const motion = scene && partMotion(scene, fractions);
  for (const part of glbParts(asset)) {
    if (partIds && (!part.id || !partIds.has(part.id))) continue;
    for (const triangle of glbTriangles(asset, part, part.id ? motion?.get(part.id) : undefined))
      yield { partId: part.id, triangle };
  }
}
