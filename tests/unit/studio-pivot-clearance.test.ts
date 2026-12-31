import {expect,it} from 'vitest';
import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import {StudioJointError} from '../../studio/kernel/joint-native-layout.js';
import {triangleIntersection,verifyPivotClearance} from '../../studio/kernel/pivot-clearance.js';

type Face=[Vec3,Vec3,Vec3];
const plate:Face=[[0,0,0],[20,0,0],[0,20,0]];
const across:Face=[[2,2,-9],[2,2,9],[15,2,0]];
const within:Face=[[3,3,0],[4,10,0],[9,4,0]];
const apart:Face=[[11,11,-4],[20,17,5],[16,18,-2]];
const shift=(face:Face,d:Vec3)=>face.map(v=>v.map((n,k)=>n+d[k])) as Face;
const reversed=([a,b,c]:Face):Face=>[c,b,a];
const identity:Frame={origin:[0,0,0],rotation:[0,0,0,1]};

function mesh(id:number,triangles:Face[],frame=identity):B3dViewMesh{
  const coordinates=triangles.flat(2);
  return {id:'b3d-'+id,frame,edges:new Float32Array(),
    primitives:[{name:'Проба',materialId:'metal',positions:Float32Array.from(coordinates,x=>x/1000),
      normals:new Float32Array(coordinates.length),uv:new Float32Array(coordinates.length/3*2)}]};
}

it('находит поперечное пересечение даже при вершине на прямой двух плоскостей независимо от обхода',()=>{
  for(const a of [plate,reversed(plate)])for(const b of [across,reversed(across)]){
    expect(triangleIntersection(a,b)).toBe('cross');
    expect(triangleIntersection(b,a)).toBe('cross');
    const move:Vec3=[1200,-715,662];
    expect(triangleIntersection(shift(a,move),shift(b,move))).toBe('cross');
  }
});

it('различает общую площадь, касание точкой или ребром и проход вне самого треугольника',()=>{
  expect(triangleIntersection(plate,reversed(plate))).toBe('coplanar');
  expect(triangleIntersection(plate,within)).toBe('coplanar');
  const touch:Face[]=[[[0,0,0],[20,0,0],[7,0,9]],[[0,0,0],[0,20,0],[-4,4,0]],
    [[0,0,0],[0,0,8],[-1,-1,0]],[[20,0,-12],[20,0,12],[25,0,0]],
    [[-10,2,-4],[-10,2,4],[0,2,0]],apart,shift(plate,[0,0,.001]),[[8,7,-2],[8,7,-2],[8,7,10]]];
  for(const tri of touch){
    expect(triangleIntersection(plate,tri)).toBeUndefined();
    expect(triangleIntersection(tri,plate)).toBeUndefined();
  }
});

it('применяет перенос и поворот сеток, сообщает исходные номера установок и не смешивает части одной петли',()=>{
  const moving=mesh(12,[plate],{origin:[0,5,-10],rotation:[Math.SQRT1_2,0,0,Math.SQRT1_2]});
  const all=[mesh(10,[plate]),mesh(11,[across]),moving,mesh(14,[shift(within,[0,-2,0])])];
  expect(()=>verifyPivotClearance(all,[{index:3,meshIds:[10,11]},{index:5,meshIds:[14]}])).toThrow(StudioJointError);
  expect(()=>verifyPivotClearance(all,[{index:3,meshIds:[10,11]}])).not.toThrow();
  expect(()=>verifyPivotClearance(all,[{index:3,meshIds:[10]},{index:5,meshIds:[12]}])).toThrow(/Стык 6.*пересеч.*4/iu);
  expect(()=>verifyPivotClearance([all[0],mesh(13,[apart])],[{index:0,meshIds:[10]},{index:1,meshIds:[13]}])).not.toThrow();
});

it('не блокирует соприкосновение в плоскости и не выдаёт подтверждение при неполном наборе тел',()=>{
  const shapes=[mesh(10,[plate]),mesh(11,[within])];
  const a={index:2,meshIds:[10]},b={index:6,meshIds:[11]};
  expect(()=>verifyPivotClearance(shapes,[a,b])).not.toThrow();
  for(const second of [{index:6,meshIds:[14]},{index:6,meshIds:[10]},{index:6,meshIds:[]}]){
    expect(()=>verifyPivotClearance(shapes,[a,second])).toThrow(StudioJointError);
  }
  expect(()=>verifyPivotClearance([shapes[0],mesh(11,[])],[a,b])).toThrow(StudioJointError);
});

function cube(min:number,max:number):Face[]{
  const a=min,b=max;
  const p:Vec3[]=[[a,a,a],[b,a,a],[b,b,a],[a,b,a],[a,a,b],[b,a,b],[b,b,b],[a,b,b]];
  return [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].flatMap(([w,x,y,z]):Face[]=>
    [[p[w],p[x],p[y]],[p[y],p[z],p[w]]]);
}

const volumePair=(a:Face[],b:Face[],y=0)=>verifyPivotClearance(
  [mesh(10,a),mesh(11,b,{...identity,origin:[0,y,0]})],[{index:2,meshIds:[10]},{index:5,meshIds:[11]}]);

it('обнаруживает положительный объём при одинаковых проекциях XZ и сдвиге по высоте',()=>{
  const shell=cube(0,125);
  expect(()=>volumePair(shell,shell,100)).toThrow(/Стык 6.*пересеч.*3/iu);
  expect(()=>volumePair(shell,shell)).toThrow(StudioJointError);
});

it('распознаёт вложенное тело независимо от порядка двух замкнутых оболочек',()=>{
  const shell=cube(0,125),insert=cube(25,75);
  expect(()=>volumePair(shell,insert)).toThrow(StudioJointError);
  expect(()=>volumePair(insert,shell)).toThrow(StudioJointError);
});

it('отличает касание по совпадающей плоскости от общего объёма и не приписывает объём одиночным граням',()=>{
  const shell=cube(0,125),insert=cube(25,75);
  expect(()=>volumePair(shell,shell,125)).not.toThrow();
  expect(()=>volumePair(shell,shell.map(reversed),125)).not.toThrow();
  expect(()=>volumePair([...shell,...shell.map(reversed)],shell,125)).not.toThrow();
  expect(()=>volumePair([plate],[within])).not.toThrow();
  expect(()=>volumePair(shell,[insert[0]])).not.toThrow();
  expect(()=>volumePair(shell.slice(1),insert)).not.toThrow();
});

it('считает только пары положительно перекрывающихся габаритов без доказанного объёма',()=>{
  const shell=cube(0,125),insert=cube(25,75);
  const open=shell.slice(1);
  expect(volumePair(open,insert)).toBe(1);
  expect(volumePair(insert,open)).toBe(1);
  expect(volumePair(open,shell,125)).toBe(0);
  expect(volumePair(shell,shell,125)).toBe(0);
  expect(volumePair(open,insert,300)).toBe(0);
  expect(volumePair([plate],[within])).toBe(0);
  expect(verifyPivotClearance([],[])).toBe(0);
  expect(verifyPivotClearance([mesh(10,open),mesh(11,insert),mesh(12,insert)],
    [{index:3,meshIds:[10]},{index:5,meshIds:[11,12]}])).toBe(2);
});
