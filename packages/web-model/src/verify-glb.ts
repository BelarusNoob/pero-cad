import type { Scene } from './spec.js';

type Accessor = { type:string; componentType:number; count:number; bufferView:number; min:number[]; max:number[] };
type Wire = { asset:{version:string}; scene:number; scenes:{nodes:number[]}[]; buffers:{byteLength:number}[];
  nodes:{mesh?:number;children?:number[];extras?:{partId?:string;materialId?:string}}[];
  meshes:{primitives:{material:number;attributes:{POSITION:number}}[]}[];
  materials:{extras?:{materialId?:string}}[]; accessors:Accessor[]; bufferViews:{byteOffset:number;byteLength:number;buffer:number}[] };

/** Inspect the final binary the browser will download, in the CAD encoder's metre coordinate system. */
export function verifyGlbParts(bytes: Buffer, scene: Scene) {
  const fail = () => { throw Error('Детали сохранённого GLB расходятся с CAD-моделью.'); };
  if (bytes.length<28 || bytes.toString('ascii',0,4)!=='glTF' || bytes.readUInt32LE(4)!==2 ||
      bytes.readUInt32LE(8)!==bytes.length || bytes.toString('ascii',16,20)!=='JSON') return fail();
  const jsonEnd=20+bytes.readUInt32LE(12), binary=jsonEnd+8;
  if (binary>bytes.length || bytes.toString('latin1',jsonEnd+4,binary)!=='BIN\0' ||
      binary+bytes.readUInt32LE(jsonEnd)!==bytes.length) return fail();
  const doc=JSON.parse(bytes.toString('utf8',20,jsonEnd)) as Wire;
  if (doc.asset.version!=='2.0' || doc.buffers.length!==1 || doc.buffers[0].byteLength>bytes.length-binary) return fail();
  const expected=new Map([...scene.panels,...(scene.solids??[])].map(p=>[p.id,p]));
  const visited=new Set<number>();
  const pending=[...doc.scenes[doc.scene??0].nodes];
  while (pending.length) {
    const index=pending.pop()!, node=doc.nodes[index];
    if (!node || visited.has(index)) return fail();
    visited.add(index);
    for (const child of node.children??[]) pending.push(child);
    if (node.mesh===undefined) continue;
    const id=node.extras?.partId, part=id ? expected.get(id) : undefined;
    const primitives=doc.meshes[node.mesh]?.primitives;
    if (!id || !part || node.extras?.materialId!==part.materialId || !primitives?.length ||
        doc.materials[primitives[0].material]?.extras?.materialId!==part.materialId) return fail();
    expected.delete(id);
    const lo=[Infinity,Infinity,Infinity], hi=[-Infinity,-Infinity,-Infinity];
    for (const primitive of primitives) {
      const a=doc.accessors[primitive.attributes.POSITION], view=a && doc.bufferViews[a.bufferView];
      if (!view || view.buffer!==0 || a.type!=='VEC3' || a.componentType!==5126 || !Number.isSafeInteger(a.count) ||
          a.count<=0 || a.count%3 || a.count*12!==view.byteLength || view.byteOffset<0 ||
          view.byteOffset+view.byteLength>doc.buffers[0].byteLength) return fail();
      const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
      const start=binary+view.byteOffset;
      for (let vertex=0;vertex<a.count;vertex++) for (let axis=0;axis<3;axis++) {
        const coordinate=bytes.readFloatLE(start+12*vertex+4*axis);
        if (!Number.isFinite(coordinate)) return fail();
        min[axis]=Math.min(min[axis],coordinate);
        max[axis]=Math.max(max[axis],coordinate);
      }
      for (let axis=0;axis<3;axis++) {
        if (min[axis]!==a.min[axis] || max[axis]!==a.max[axis]) return fail();
        lo[axis]=Math.min(lo[axis],min[axis]*1000);
        hi[axis]=Math.max(hi[axis],max[axis]*1000);
      }
    }
    // Curves and milling are tessellated for display; plain rectangular boards have exact extents.
    if ('plane' in part && !part.contours?.length && !part.bend && !part.milling?.length &&
        lo.some((v,i)=>Math.abs(v-part.min[i])>.1 || Math.abs(hi[i]-part.max[i])>.1)) return fail();
  }
  if (expected.size) fail();
}
