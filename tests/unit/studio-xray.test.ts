import {BoxGeometry,BufferGeometry,Float32BufferAttribute,Group,LineBasicMaterial,LineSegments,
  Mesh,MeshStandardMaterial,Texture,type Object3D} from 'three';
import {expect,it} from 'vitest';
import type {Artifact} from '../../apps/frontend/src/artifacts.js';
import {prepareArtifact} from '../../apps/frontend/src/scene/artifact-model.js';
import {paintModel} from '../../apps/frontend/src/scene/artifact-light.js';

const normal={xray:false,dark:false,selected:null};
const xray={...normal,xray:true};
const ids=new Set(['a']);
const edgePoints=()=>new Float32BufferAttribute([0,0,0,.4,.1,.2],3);

function model(root:Group){
  const parts:Artifact['parts']=[];
  root.traverse(n=>{
    if(n.userData.partId)parts.push({id:n.userData.partId,name:'Механизм',material:'Латунь',
      min:[0,0,0],max:[400,300,200],color:'#a65723'});
  });
  return prepareArtifact(root,{motions:[],bounds:{min:[0,0,0],max:[400,300,200]},parts});
}
function pair(role?:string){
  const root=new Group();
  const owner=new Group();
  owner.userData={partId:'a',role};
  const source=new MeshStandardMaterial({color:'#502826',emissive:'#191912',emissiveIntensity:.3});
  const first=new Mesh(new BoxGeometry(.1,.2,.3),source);
  const second=new Mesh(new BoxGeometry(.2,.3,.2),source);
  owner.add(new Group().add(first,second));
  return {first,second,owner,root:root.add(owner),source};
}
function outlines(root:Object3D,visible=true){
  const result:LineSegments<BufferGeometry,LineBasicMaterial>[]=[];
  root.traverse(node=>{if(node instanceof LineSegments&&(!visible||node.visible))result.push(node);});
  return result;
}

it('сохраняет оттенок, карты поверхности и исходную прозрачность при повторном переключении',()=>{
  const {root,first,source}=pair();
  const map=new Texture(),normalMap=new Texture();
  Object.assign(source,{map,normalMap,roughnessMap:map,alphaMap:map,opacity:.35,transparent:true,depthWrite:false});
  let disposed=0;
  map.addEventListener('dispose',()=>disposed++);
  const paint=paintModel(model(root));
  const copy=first.material;
  for(let i=0;i<4;i++){
    paint.update({...xray,dark:i%2===1});
    expect(first.material).toBe(copy);
    expect(copy.map).toBe(map);
    expect(copy.normalMap).toBe(normalMap);
    expect(copy.alphaMap).toBe(map);
    expect(copy.roughnessMap).toBe(map);
    expect(copy.color.getHexString()).toBe('502826');
    expect(copy.emissiveIntensity).toBe(.3);
    expect(copy.opacity).toBe(.22);
    expect(copy.depthWrite).toBe(false);
    expect(first.castShadow||first.receiveShadow).toBe(false);
    paint.update(normal);
    expect(copy.opacity).toBe(.35);
    expect(copy.depthWrite).toBe(false);
    expect(copy.transparent).toBe(true);
    expect(source.map).toBe(map);
    expect(source.opacity).toBe(.35);
  }
  expect(disposed).toBe(0);
  paint.dispose();
  expect(disposed).toBe(1);
});

it('по ближайшему узлу детали оставляет плотность фурнитуры, сохраняя ручную прозрачность и скрытие',()=>{
  for(const role of ['fastener','hardware','hardware_proxy']){
    const {root,owner,first,second}=pair(role);
    const child=new Mesh(new BoxGeometry(.1,.2,.3),new MeshStandardMaterial());
    child.userData={partId:'b',role:'panel'};
    owner.add(child);
    const paint=paintModel(model(root));
    paint.update(xray);
    for(const mesh of [first,second]){
      expect(mesh.material.opacity).toBe(1);
      expect(mesh.material.transparent).toBe(false);
      expect(mesh.material.depthWrite).toBe(true);
      expect(mesh.castShadow||mesh.receiveShadow).toBe(false);
    }
    expect(child.material.opacity).toBe(.22);
    expect(child.material.color.getHexString()).toBe('a65723');
    paint.update({...xray,transparentIds:ids});
    expect(first.material.opacity).toBeLessThan(.22);
    expect(first.material.depthWrite).toBe(false);
    paint.update({...xray,hiddenIds:ids});
    expect(first.visible||second.visible).toBe(false);
    expect(child.visible).toBe(true);
    paint.update(normal);
    expect(first.visible&&first.castShadow&&first.receiveShadow).toBe(true);
    paint.dispose();
  }
});

it('использует один нативный контур на все поверхности, сохраняет движение, выбор, замер и отсутствие дублей',()=>{
  const {root,owner}=pair();
  const points=edgePoints();
  const paint=paintModel(model(root),new Map([[owner,points]]));
  paint.update(normal);
  expect(outlines(root)).toHaveLength(0);
  paint.update(xray);
  const [line]=outlines(root);
  expect(outlines(root)).toHaveLength(1);
  expect(line.parent).toBe(owner);
  expect(line.geometry.getAttribute('position')).toBe(points);
  expect(line.material.color.getHexString()).toBe('322e29');
  expect(line.material.opacity).toBe(.34);
  expect(line.material.transparent).toBe(true);
  expect(line.material.depthWrite).toBe(false);
  expect(line.material.linewidth).toBe(1);
  paint.update({...xray,selected:'a'});
  expect(line.material.color.getHexString()).toBe('c4542b');
  paint.update({...xray,measuredIds:ids});
  expect(line.material.color.getHexString()).toBe('008993');
  paint.update({...xray,hiddenIds:ids});
  expect(outlines(root)).toHaveLength(0);
  paint.update({...xray,dark:true});
  expect(line.material.color.getHexString()).toBe('322e29');
  const count=outlines(root,false).length;
  for(let i=0;i<10;i++){paint.update(normal);paint.update(xray);}
  expect(outlines(root,false)).toHaveLength(count);
  expect(outlines(root)[0]).toBe(line);
  paint.dispose();
});

it('для гладкой сетки без нативных рёбер не строит проволоку в рентгене, возвращает обычную обводку при выборе',()=>{
  const {root,owner,first}=pair();
  const paint=paintModel(model(root),new Map([[owner,null]]));
  paint.update({...xray,selected:'a'});
  expect(outlines(root)).toHaveLength(0);
  expect(first.material.opacity).toBe(1);
  expect(first.material.emissive.getHexString()).toBe('c65432');
  paint.update({...normal,selected:'a'});
  expect(outlines(root)).toHaveLength(2);
  paint.update({...xray,measuredIds:ids});
  expect(outlines(root)).toHaveLength(0);
  expect(first.material.emissive.getHexString()).toBe('008993');
  expect(first.material.opacity).toBe(.22);
  paint.update(normal);
  expect(outlines(root)).toHaveLength(0);
  paint.dispose();
});

it('при отсутствии нативной записи показывает грань с углом 27 градусов только в рентгене',()=>{
  const angle=27*Math.PI/180;
  const geometry=new BufferGeometry().setAttribute('position',new Float32BufferAttribute([
    0,0,0,1,0,0,0,1,0,1,0,0,0,0,0,0,-Math.cos(angle),Math.sin(angle),
  ],3));
  const mesh=new Mesh(geometry,new MeshStandardMaterial());
  mesh.userData={partId:'a'};
  const paint=paintModel(model(new Group().add(mesh)));
  paint.update(xray);
  const [edge]=outlines(mesh);
  expect(edge.geometry.getAttribute('position').count).toBe(10);
  expect(edge.material.color.getHexString()).toBe('322e29');
  expect(edge.material.opacity).toBe(.34);
  paint.update({...normal,measuredIds:ids});
  const visible=outlines(mesh);
  expect(visible).toHaveLength(1);
  expect(visible[0].geometry.getAttribute('position').count).toBe(8);
  expect(visible[0].material.color.getHexString()).toBe('008993');
  paint.dispose();
});

it('отдельные линии в рентгене сохраняют свой цвет, ручной выбор и исходную глубину',()=>{
  const source=new LineBasicMaterial({color:'#635433'});
  const wire=new LineSegments(new BufferGeometry().setAttribute('position',edgePoints()),source);
  wire.userData.partId='a';
  const paint=paintModel(model(new Group().add(wire)));
  paint.update(xray);
  expect(wire.material.color.getHexString()).toBe('635433');
  expect(wire.material.opacity).toBe(1);
  expect(wire.material.depthWrite).toBe(true);
  paint.update({...xray,selected:'a'});
  expect(wire.material.color.getHexString()).toBe('c4542b');
  paint.update(normal);
  expect(wire.material.color.getHexString()).toBe('635433');
  expect(wire.material.depthWrite).toBe(true);
  expect(wire.material.opacity).toBe(1);
  expect(source.color.getHexString()).toBe('635433');
  paint.dispose();
});
