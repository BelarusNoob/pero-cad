import { Matrix4, Quaternion, Vector3 } from 'three';
import { projectedRange } from './contours.js';
import { accessorLayout, badGlb, glbParts, glbTriangles, readGlbArtifact } from './glb-artifact.js';
import { verifyGlbMachining } from './verify-glb-machining.js';
import {woodTint,woodTextureMean} from './texture-library.js';
import type { PreviewPart, Scene, ScenePanel, Solid, Vec3 } from './spec.js';

const linearChannel = (hex: string) => {
  const srgb = Number.parseInt(hex, 16) / 255;
  return srgb <= .04045 ? srgb / 12.92 : ((srgb + .055) / 1.055) ** 2.4;
};

function physicalBounds(part: ScenePanel | Solid | PreviewPart) {
  if (!('plane' in part) || part.frame || part.bend || !part.contours?.length) return part;
  const [u, v] = part.plane === 'xy' ? [0, 1] : part.plane === 'xz' ? [0, 2] : [1, 2];
  const [uMin, uMax] = projectedRange(part.contours[0], [1, 0]);
  const [vMin, vMax] = projectedRange(part.contours[0], [0, 1]);
  const min = [...part.min], max = [...part.max];
  min[u] += uMin;
  min[v] += vMin;
  max[u] = part.min[u] + uMax;
  max[v] = part.min[v] + vMax;
  return { min, max };
}

/** Inspect the final binary the browser will download, in the CAD encoder's metre coordinate system. */
export function verifyGlbParts(bytes: Buffer, scene: Scene, { legacyMaterialNames = false, includePreviewParts = false } = {}) {
  const asset = readGlbArtifact(bytes), { doc } = asset;
  const expected = new Map<string, ScenePanel | Solid | PreviewPart>();
  for (const part of [...scene.panels, ...(scene.solids ?? []), ...(includePreviewParts ? scene.previewParts ?? [] : [])]) {
    if (includePreviewParts && expected.has(part.id)) return badGlb('Повторяется ID детали «' + part.id + '».');
    expected.set(part.id, part);
  }
  const stock = new Map(scene.materials.map(material => [material.id, material]));
  const checkedMaterials = new Set<number>();
  for (const motion of scene.motions ?? []) for (const track of motion.tracks) {
    if (track.partIds.some(id => !expected.has(id))) badGlb('Не найдена деталь траектории «' + motion.label + '».');
  }
  const seenPositions=new Set<number>();
  const sharedPositions=new Set<number>();
  for (const node of doc.nodes) {
    const position=node.mesh===undefined ? undefined : doc.meshes[node.mesh]?.primitives[0]?.attributes.POSITION;
    if(position===undefined)continue;
    if(seenPositions.has(position))sharedPositions.add(position);
    else seenPositions.add(position);
  }
  const accessorBounds=new Map<number,{min:number[];max:number[]}>();
  function readBounds(position:number) {
    const cached=accessorBounds.get(position);
    if(cached)return cached;
    const {entry:a, at, stride}=accessorLayout(asset,position,12);
    if(a.type!=='VEC3' || a.componentType!==5126)return badGlb();
    const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
    for(let vertex=0;vertex<a.count;vertex++) for(let axis=0;axis<3;axis++) {
      const coordinate=bytes.readFloatLE(at+stride*vertex+4*axis);
      if(!Number.isFinite(coordinate))return badGlb();
      min[axis]=Math.min(min[axis],coordinate);
      max[axis]=Math.max(max[axis],coordinate);
    }
    if(min.some((value,axis)=>value!==a.min?.[axis] || max[axis]!==a.max?.[axis]))return badGlb();
    const result={min,max};
    accessorBounds.set(position,result);
    return result;
  }
  for (const mesh of glbParts(asset)) {
    const { id, materialId, world, primitives } = mesh, part = id ? expected.get(id) : undefined;
    if (!id || !part || materialId!==part.materialId) return badGlb();
    const materialIndex = primitives[0].material, encoded = doc.materials[materialIndex], expectedStock = stock.get(part.materialId);
    const encodedId = encoded?.extras?.materialId;
    if (encodedId !== part.materialId &&
        !(legacyMaterialNames && encodedId === undefined && encoded?.name && encoded.name === expectedStock?.name))
      return badGlb();
    if (expectedStock && !checkedMaterials.has(materialIndex)) {
      const base = expectedStock.baseMaterialId ? stock.get(expectedStock.baseMaterialId) : undefined;
      const tinted = base && base.color.toLowerCase() !== expectedStock.color.toLowerCase();
      const pbr = encoded.pbrMetallicRoughness;
      const layers=expectedStock.panelLayers;
      if (layers && (!(['core','front','back'] as const).every(key=>encoded.extras?.panelLayers?.[key]===layers[key]) ||
          expectedStock.texture && pbr?.baseColorTexture === undefined))
        badGlb('Изменилась основа или облицовка материала «' + expectedStock.id + '».');
      let wood:readonly number[]|undefined;
      const key=expectedStock.texture?.image;
      if(!legacyMaterialNames&&key&&woodTint(expectedStock,base)){
        const index=pbr?.baseColorTexture?.index;
        const texture=index===undefined?undefined:doc.textures?.[index];
        const image=texture&&doc.images?.[texture.source];
        const view=image&&doc.bufferViews[image.bufferView];
        const offset=view?.byteOffset??0;
        const derived=key+'-light-'+expectedStock.color.slice(1).toLowerCase();
        if(!image||(image.name!==key&&image.name!==derived)||!view||view.buffer!==0||!Number.isSafeInteger(offset)||offset<0||
          !Number.isSafeInteger(view.byteLength)||view.byteLength<=0||offset+view.byteLength>doc.buffers[0].byteLength)
          return badGlb('Не подтверждена текстура материала «'+expectedStock.id+'».');
        wood=woodTextureMean(key,bytes.subarray(asset.start+offset,asset.start+offset+view.byteLength));
        if(!wood)return badGlb('Недоступен цвет текстуры «'+expectedStock.id+'».');
      }
      if (!pbr?.baseColorTexture || tinted || wood) {
        const color = expectedStock.color;
        if ([1, 3, 5].some((at, i) => {
          const factor=pbr?.baseColorFactor?.[i]??Infinity;
          return !Number.isFinite(factor)||factor<0||factor>1||
            Math.abs(factor*(wood?.[i]??1)-linearChannel(color.slice(at,at+2)))>1e-6;
        }))badGlb('Изменилась фактическая окраска материала «' + expectedStock.id + '».');
      }
      if (!legacyMaterialNames && expectedStock.roughness !== undefined &&
          Math.abs((pbr?.roughnessFactor ?? Infinity) - expectedStock.roughness) > 1e-6)
        badGlb('Изменилась шероховатость материала «' + expectedStock.id + '».');
      checkedMaterials.add(materialIndex);
    }
    expected.delete(id);
    const lo=[Infinity,Infinity,Infinity], hi=[-Infinity,-Infinity,-Infinity];
    function extendBounds(point: Vec3) {
      for (let axis = 0; axis < 3; axis++) {
        lo[axis] = Math.min(lo[axis], point[axis]);
        hi[axis] = Math.max(hi[axis], point[axis]);
      }
    }
    if ('geometry' in part && sharedPositions.has(primitives[0].attributes.POSITION)) {
      const frame=new Matrix4().compose(new Vector3(...part.frame.origin).multiplyScalar(.001),
        new Quaternion(...part.frame.rotation),new Vector3(1,1,1));
      if(frame.elements.some((value,element)=>Math.abs(value-world.elements[element])>1e-7))return badGlb();
    }
    const frame = world.elements;
    if (frame[3] || frame[7] || frame[11] || frame[15] !== 1) return badGlb();
    const axes = [0, 1, 2].map(i => [i, i + 4, i + 8].filter(j => Math.abs(frame[j]) > 1e-12));
    const lines = 'primitive' in part && part.primitive === 'lines';
    for (const primitive of primitives) {
      const position = primitive.attributes.POSITION;
      const { min, max } = readBounds(position);
      if (lines) {
        const { entry, at, stride } = accessorLayout(asset, position, 12);
        if (primitive.mode !== 1 || primitive.indices !== undefined || entry.count % 2 !== 0)
          return badGlb('Некорректные отрезки справочного контура.');
        const vertex = new Vector3();
        for (let index = 0; index < entry.count; index++) {
          const offset = at + index * stride;
          vertex.set(bytes.readFloatLE(offset), bytes.readFloatLE(offset + 4), bytes.readFloatLE(offset + 8));
          extendBounds(vertex.applyMatrix4(world).multiplyScalar(1000).toArray());
        }
        continue;
      }
      if ((primitive.mode ?? 4) !== 4 || (primitive.indices === undefined && doc.accessors[position].count % 3))
        return badGlb('Некорректная сетка.');
      if (primitive.indices === undefined && axes.every(row => row.length === 1)) {
        for (const [i, [j]] of axes.entries()) {
          const axis = Math.floor(j / 4), direction = frame[j], translation = frame[i + 12];
          lo[i] = Math.min(lo[i], ((direction < 0 ? max[axis] : min[axis]) * direction + translation) * 1000);
          hi[i] = Math.max(hi[i], ((direction < 0 ? min[axis] : max[axis]) * direction + translation) * 1000);
        }
        continue;
      }
      // The transformed corners of a bounding box overestimate rotated curves and clipped surfaces.
      for (const triangle of glbTriangles(asset, { ...mesh, primitives: [primitive] }))
        for (const point of triangle) extendBounds(point);
    }
    const { min, max } = physicalBounds(part);
    const rectangular = 'plane' in part && !part.contours?.length && !part.bend && !part.milling?.length;
    const tolerance = rectangular ? .1 : .25; // A turned mesh may lose up to .1 mm at each of its two sampling stages.
    const subtractive = 'plane' in part && (part.bend || part.milling?.length);
    if (lo.some((value, axis) => !Number.isFinite(value) || !Number.isFinite(hi[axis]) ||
      value < min[axis] - tolerance || hi[axis] > max[axis] + tolerance ||
      !subtractive && (value > min[axis] + tolerance || hi[axis] < max[axis] - tolerance)))
      return badGlb('Изменились положение или габариты детали «' + id + '».');
    if ('plane' in part && part.milling?.length) verifyGlbMachining(part, glbTriangles(asset, mesh));
  }
  if (expected.size) badGlb();
}
