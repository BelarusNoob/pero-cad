import { BoxGeometry, BufferGeometry, Group, LineBasicMaterial, LineSegments, Mesh,
  MeshStandardMaterial, Raycaster, Texture, Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { Artifact, Point3 } from '../../apps/frontend/src/artifacts.js';
import { prepareArtifact, artifactDirection } from '../../apps/frontend/src/scene/artifact-model.js';
import { paintModel } from '../../apps/frontend/src/scene/artifact-light.js';
import { pickPart } from '../../apps/frontend/src/scene/artifact-inspect.js';

type Input = Pick<Artifact, 'sourceFormat'|'referenceView'|'parts'|'motions'|'bounds'>;
const record = (id:string) => ({
  id, name:id, material:'Плита', color:'#dd8888', min:[0,0,0] as Point3, max:[1,1,1] as Point3,
});
function fixture(sourceFormat?:Input['sourceFormat']){
  const root=new Group();
  const part=(id:string,x:number,z:number)=>{
    const mesh=new Mesh(new BoxGeometry(.1,.2,.04),new MeshStandardMaterial());
    mesh.userData.partId=id;
    mesh.position.set(x/1000,.15,z/1000);
    root.add(mesh);
    return mesh;
  };
  const door=part('door',925,140);
  const drawer=part('drawer',340,200);
  const data:Input={
    sourceFormat,bounds:{min:[100,50,100],max:[1100,650,500]},
    parts:[record('door'),record('drawer')],
    motions:[
      {id:'left',label:'Левая дверь',kind:'door',base:0,
        tracks:[{type:'hinge',partIds:['door'],pivot:[1075,150,140],axis:[0,50,0],angleDegrees:-90}]},
      {id:'right',label:'Ящик справа',kind:'drawer',base:0,
        tracks:[{type:'slide',partIds:['drawer'],offset:[15,0,-200]}]},
    ],
  };
  return {root,door,drawer,data};
}
const position=(node:Mesh|LineSegments)=>node.getWorldPosition(new Vector3()).toArray().map(Math.round);
const state={dark:false,xray:false,selected:null};

it('возвращает левую дверь, правый ящик и ход к зрителю после повторной загрузки нативного B3D',()=>{
  const {root,door,drawer,data}=fixture('b3d');
  data.referenceView={direction:[-.5,.3,-1],flipDepth:true,perspectiveOnly:true};
  const scene=prepareArtifact(root,data);
  expect(position(door)).toEqual([-325,100,160]);
  expect(position(drawer)).toEqual([260,100,100]);
  expect(scene.frame.matrixWorld.determinant()).toBeGreaterThan(0);
  expect(artifactDirection(data,'home').toArray()).toEqual([.5,.3,1]);
  scene.pose(new Map([['left',1]]));
  expect(position(door)).toEqual([-475,100,310]);
  expect(position(drawer)).toEqual([260,100,100]);
  scene.pose(1);
  expect(position(drawer)).toEqual([245,100,300]);
  scene.pose(0);
  expect(position(door)).toEqual([-325,100,160]);
});

it('при сохранённом ракурсе из +Z сохраняет правую систему и материал без второго отражения',()=>{
  for (const kind of ['b3d','skp'] as const) {
    const {root,door,data}=fixture(kind);
    data.referenceView={direction:[.15,.1,1],flipDepth:kind==='b3d'};
    const scene=prepareArtifact(root,data);
    expect(scene.frame.matrixWorld.determinant()).toBeGreaterThan(0);
    expect(position(door)).toEqual([325,100,-160]);
    expect(artifactDirection(data,'home').toArray()).toEqual([.15,.1,1]);
    expect(artifactDirection(data,'front').toArray()).toEqual([0,0,1]);
    expect(artifactDirection(data,'side').toArray()).toEqual([1,0,0]);
  }
});

it('исходные оси программы студии не зависят от ракурса внутреннего B3D',()=>{
  const {root,door,data}=fixture();
  data.referenceView={direction:[-.25,.35,-1],flipDepth:true};
  prepareArtifact(root,data);
  expect(position(door)).toEqual([325,100,160]);
  expect(artifactDirection(data,'home').toArray()).toEqual([.5,.33,1]);
});

it('не теряет отдельные линии SketchUp, позволяет скрыть и выбрать их',()=>{
  const root=new Group();
  const lines=new LineSegments(new BufferGeometry().setFromPoints([new Vector3(0,0,0),new Vector3(1,0,0)]),
    new LineBasicMaterial({color:'#334455'}));
  lines.userData.partId='wire';
  root.add(lines);
  const data:Input={sourceFormat:'skp',bounds:{min:[0,0,0],max:[1000,0,0]},parts:[record('wire')],motions:[]};
  const model=prepareArtifact(root,data);
  const paint=paintModel(model);
  const ray=new Raycaster(new Vector3(0,0,10),new Vector3(0,0,-1));
  paint.update(state);
  expect(pickPart(ray,[lines])).toBe('wire');
  paint.update({...state,hiddenIds:new Set(['wire'])});
  expect(pickPart(ray,[lines])).toBeNull();
  paint.update({...state,selected:'wire'});
  expect(lines.visible).toBe(true);
  expect(lines.material.color.getHexString()).not.toBe('334455');
  paint.update(state);
  expect(lines.material.color.getHexString()).toBe('334455');
  paint.dispose();
});

it('сохраняет исходную полупрозрачность, карту материала и обе стороны после рентгена',()=>{
  const {root,door,data}=fixture('skp');
  const map=new Texture(),normalMap=new Texture();
  Object.assign(door.material,{map,normalMap,transparent:true,opacity:.35,depthWrite:false});
  const paint=paintModel(prepareArtifact(root,data));
  paint.update({...state,xray:true});
  expect(door.material.map).toBe(map);
  expect(door.material.normalMap).toBe(normalMap);
  paint.update(state);
  expect(door.material.map).toBe(map);
  expect(door.material.normalMap).toBe(normalMap);
  expect(door.material.transparent).toBe(true);
  expect(door.material.opacity).toBe(.35);
  expect(door.material.depthWrite).toBe(false);
  paint.dispose();
});
