import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Raycaster, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { paintModel } from '../../apps/frontend/src/scene/artifact-light.js';
import { prepareArtifact } from '../../apps/frontend/src/scene/artifact-model.js';
import { OrbitMemory, pickPart } from '../../apps/frontend/src/scene/artifact-inspect.js';
import type { Artifact } from '../../apps/frontend/src/artifacts.js';

function fixture() {
  const root = new Group();
  const door = new Group();
  door.userData.partId = 'door';
  const material = new MeshStandardMaterial();
  const slab = () => new Mesh(new BoxGeometry(.1,.1,.02),material);
  const face=slab(), trim=slab(), inside=slab();
  trim.position.z = -.02;
  inside.position.z = .3;
  inside.userData.partId='inside';
  door.add(face, trim);
  root.add(door, inside);
  const data: Pick<Artifact, 'bounds'|'parts'|'motions'> = {
    bounds:{min:[-50,-50,-30],max:[50,50,310]},
    parts:['door','inside'].map(id=>({
      id,name:id,color:'#845840',material:'Шпон',min:[-50,-50,0],max:[50,50,20],
    })),
    motions:[{id:'door',kind:'door',label:'Дверь',base:0,
      tracks:[{type:'hinge',partIds:['door'],pivot:[-50,0,0],axis:[0,1,0],angleDegrees:90}]}],
  };
  const model=prepareArtifact(root,data);
  const paint=paintModel(model);
  const ray=new Raycaster(new Vector3(0,50,1000),new Vector3(0,0,-1));
  const pick=(transparent?:ReadonlySet<string>)=>pickPart(ray,[face,trim,inside],transparent);
  return {paint,model,face,trim,inside,pick};
}

const normal={xray:false,dark:false,selected:null};
const door=new Set(['door']);

it('скрывает деталь вместе с кромкой, выключает тень и исключает обе поверхности из выбора',()=>{
  const {paint,pick,face,trim,inside}=fixture();
  paint.update(normal);
  expect(pick()).toBe('door');
  paint.update({...normal,hiddenIds:door,selected:'door'});
  expect(face.visible).toBe(false);
  expect(trim.visible).toBe(false);
  expect(face.castShadow).toBe(false);
  expect(inside.visible).toBe(true);
  expect(pick()).toBe('inside');
  paint.update({...normal,hiddenIds:new Set(['door','inside']),xray:true});
  expect(pick()).toBeNull();
  paint.update(normal);
  expect(pick()).toBe('door');
});

it('позволяет выбрать содержимое за полупрозрачным фасадом, сохраняет его собственный цвет и возвращает его в работу',()=>{
  const {paint,pick,face,trim,inside}=fixture();
  paint.update({...normal,transparentIds:door});
  expect(face.material.transparent).toBe(true);
  expect(face.material.opacity).toBeGreaterThan(0);
  expect(face.material.opacity).toBeLessThan(.5);
  expect(face.material.depthWrite).toBe(false);
  expect(face.material.color.getHexString()).toBe('845840');
  expect(trim.material.transparent).toBe(true);
  expect(inside.material.transparent).toBe(false);
  expect(pick(door)).toBe('inside');
  paint.update({...normal,transparentIds:door,hiddenIds:new Set(['inside'])});
  expect(pick(door)).toBe('door');
  paint.update({...normal,xray:true,transparentIds:door});
  expect(face.material.opacity).toBeLessThanOrEqual(inside.material.opacity);
  paint.update({...normal,transparentIds:door});
  expect(face.material.transparent).toBe(true);
  expect(face.material.color.getHexString()).toBe('845840');
  paint.update(normal);
  expect(face.material.opacity).toBe(1);
  expect(face.material.depthWrite).toBe(true);
  expect(face.castShadow).toBe(true);
});

it('измерение и выделение различимы, скрытая при повороте деталь появляется в актуальном положении',()=>{
  const {paint,face,inside,model,pick}=fixture();
  paint.update({...normal,selected:'inside',measuredIds:door});
  expect(face.material.emissive.getHex()).not.toBe(0);
  expect(face.material.emissive.getHex()).not.toBe(inside.material.emissive.getHex());
  paint.update({...normal,hiddenIds:door});
  model.pose(1);
  model.frame.updateMatrixWorld(true);
  paint.update(normal);
  expect(face.visible).toBe(true);
  expect(face.material.emissive.getHex()).toBe(0);
  expect(pick()).toBe('inside');
  model.pose(0);
  model.frame.updateMatrixWorld(true);
  expect(pick()).toBe('door');
});

it('сохраняет поворот, относительный масштаб и смещение при изменении габаритов этого изделия',()=>{
  const memory=new OrbitMemory();
  const size=new Vector3(300,400,0);
  const position=new Vector3(600,280,800),target=new Vector3(0,280,0);
  memory.save('one',size,'front',position,target);
  position.set(1,1,1); target.set(1,1,1);
  const next=memory.restore('one',new Vector3(800,600,0))!;
  expect(next.mode).toBe('front');
  expect(next.target.toArray()).toEqual([0,460,0]);
  expect(next.position.toArray()).toEqual([1200,460,1600]);
  expect(memory.restore('two',size)).toBeUndefined();
  expect(memory.restore('one',size)).toBeUndefined();
  memory.save(undefined,size,'home',position,target);
  expect(memory.restore(undefined,size)).toBeUndefined();
});
