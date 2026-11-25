import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Scene } from './spec.js';

type Accessor = { type:string; componentType:number; count:number; bufferView:number; min:number[]; max:number[] };
type Wire = { asset:{version:string}; scene:number; scenes:{nodes:number[]}[]; buffers:{byteLength:number}[];
  nodes:{mesh?:number;children?:number[];extras?:{partId?:string;materialId?:string};
    translation?:[number,number,number]; rotation?:[number,number,number,number]; scale?:[number,number,number]; matrix?:number[]}[];
  meshes:{primitives:{material:number;attributes:{POSITION:number}}[]}[];
  materials:{extras?:{materialId?:string}}[]; accessors:Accessor[]; bufferViews:{byteOffset:number;byteLength:number;buffer:number}[] };

/** Inspect the final binary the browser will download, in the CAD encoder's metre coordinate system. */
export function verifyGlbParts(bytes: Buffer, scene: Scene) {
  const fail = (): never => { throw Error('Детали сохранённого GLB расходятся с CAD-моделью.'); };
  if (bytes.length<28 || bytes.toString('ascii',0,4)!=='glTF' || bytes.readUInt32LE(4)!==2 ||
      bytes.readUInt32LE(8)!==bytes.length || bytes.toString('ascii',16,20)!=='JSON') return fail();
  const jsonEnd=20+bytes.readUInt32LE(12), binary=jsonEnd+8;
  if (binary>bytes.length || bytes.toString('latin1',jsonEnd+4,binary)!=='BIN\0' ||
      binary+bytes.readUInt32LE(jsonEnd)!==bytes.length) return fail();
  const doc=JSON.parse(bytes.toString('utf8',20,jsonEnd)) as Wire;
  if (doc.asset.version!=='2.0' || doc.buffers.length!==1 || doc.buffers[0].byteLength>bytes.length-binary) return fail();
  const expected=new Map([...scene.panels,...(scene.solids??[])].map(p=>[p.id,p]));
  const seenPositions=new Set<number>();
  const sharedPositions=new Set<number>();
  for (const node of doc.nodes) {
    const position=node.mesh===undefined ? undefined : doc.meshes[node.mesh]?.primitives[0]?.attributes.POSITION;
    if(position===undefined)continue;
    if(seenPositions.has(position))sharedPositions.add(position);
    else seenPositions.add(position);
  }
  const visited=new Set<number>();
  const accessorBounds=new Map<number,{min:number[];max:number[]}>();
  function readBounds(position:number) {
    const cached=accessorBounds.get(position);
    if(cached)return cached;
    const a=doc.accessors[position], view=a && doc.bufferViews[a.bufferView];
    if(!view || view.buffer!==0 || a.type!=='VEC3' || a.componentType!==5126 || !Number.isSafeInteger(a.count) ||
        a.count<=0 || a.count%3 || a.count*12!==view.byteLength || !Number.isSafeInteger(view.byteOffset) || view.byteOffset<0 ||
        view.byteOffset+view.byteLength>doc.buffers[0].byteLength)return fail();
    const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
    const start=binary+view.byteOffset;
    for(let vertex=0;vertex<a.count;vertex++) for(let axis=0;axis<3;axis++) {
      const coordinate=bytes.readFloatLE(start+12*vertex+4*axis);
      if(!Number.isFinite(coordinate))return fail();
      min[axis]=Math.min(min[axis],coordinate);
      max[axis]=Math.max(max[axis],coordinate);
    }
    if(min.some((value,axis)=>value!==a.min?.[axis] || max[axis]!==a.max?.[axis]))return fail();
    const result={min,max};
    accessorBounds.set(position,result);
    return result;
  }
  const identity=new Matrix4();
  const pending=doc.scenes[doc.scene??0].nodes.map(index=>({index,parent:identity}));
  while (pending.length) {
    const {index,parent}=pending.pop()!, node=doc.nodes[index];
    if (!node || visited.has(index)) return fail();
    visited.add(index);
    const transform=node.matrix ? new Matrix4().fromArray(node.matrix) : new Matrix4().compose(
      new Vector3(...(node.translation??[0,0,0])),new Quaternion(...(node.rotation??[0,0,0,1])),new Vector3(...(node.scale??[1,1,1])));
    if(transform.elements.some(value=>!Number.isFinite(value)))return fail();
    const world=transform.premultiply(parent);
    for (const child of node.children??[]) pending.push({index:child,parent:world});
    if (node.mesh===undefined) continue;
    const id=node.extras?.partId, part=id ? expected.get(id) : undefined;
    const primitives=doc.meshes[node.mesh]?.primitives;
    if (!id || !part || node.extras?.materialId!==part.materialId || !primitives?.length ||
        doc.materials[primitives[0].material]?.extras?.materialId!==part.materialId) return fail();
    expected.delete(id);
    const lo=[Infinity,Infinity,Infinity], hi=[-Infinity,-Infinity,-Infinity];
    if ('geometry' in part && sharedPositions.has(primitives[0].attributes.POSITION)) {
      const frame=new Matrix4().compose(new Vector3(...part.frame.origin).multiplyScalar(.001),
        new Quaternion(...part.frame.rotation),new Vector3(1,1,1));
      if(frame.elements.some((value,element)=>Math.abs(value-world.elements[element])>1e-7))return fail();
    }
    const exactPanel='plane' in part && !part.contours?.length && !part.bend && !part.milling?.length;
    for (const primitive of primitives) {
      const {min,max}=readBounds(primitive.attributes.POSITION);
      if(!exactPanel)continue;
      // Straight panels use scene-space vertices. Compose the node poses when checking their bounds.
      for(const x of [min[0],max[0]]) for(const y of [min[1],max[1]]) for(const z of [min[2],max[2]]) {
        const point=new Vector3(x,y,z).applyMatrix4(world).multiplyScalar(1000).toArray();
        for(let axis=0;axis<3;axis++) {
          lo[axis]=Math.min(lo[axis],point[axis]);
          hi[axis]=Math.max(hi[axis],point[axis]);
        }
      }
    }
    // Curves and milling are tessellated for display; plain rectangular boards have exact extents.
    if (exactPanel && lo.some((v,i)=>Math.abs(v-part.min[i])>.1 || Math.abs(hi[i]-part.max[i])>.1)) return fail();
  }
  if (expected.size) fail();
}
