import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';

const step = .25;

function frontCasterGroups(scene) {
  const groups=new Map();
  for(const part of scene.solids??[]){
    if(part.materialId!=='component-caster-tread'||!part.groupId)continue;
    const wheels=groups.get(part.groupId)??[];
    wheels.push(part);groups.set(part.groupId,wheels);
  }
  const owner=scene.modules.find(module=>[...groups.values()].filter(items=>items[0].moduleId===module.id).length===4);
  if(!owner)return;
  const angle=owner.yaw*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
  const centers=[...groups].filter(([,items])=>items[0].moduleId===owner.id).map(([id,items])=>{
    const center=axis=>items.reduce((sum,item)=>sum+(item.min[axis]+item.max[axis])/2,0)/items.length;
    const x=center(0)-owner.x,z=center(2)-owner.z;
    return {id,x:c*x-s*z,z:s*x+c*z};
  });
  return centers.sort((a,b)=>a.z-b.z).slice(0,2).sort((a,b)=>a.x-b.x).map(item=>item.id);
}

function project(camera,point) {
  const [x,y,w]=camera.map(row=>row[3]+row.slice(0,3).reduce((sum,value,i)=>sum+value*point[i],0));
  return w>0?[x/w,y/w,1/w]:undefined;
}

function intersectScan(points,at,axis,group) {
  const cross=1-axis,result=[];
  for(const [i,a] of points.entries()){
    const b=points[(i+1)%points.length];
    if((a[cross]>at)===(b[cross]>at))continue;
    const proportion=(at-a[cross])/(b[cross]-a[cross]);
    result.push([a[axis]+proportion*(b[axis]-a[axis]),a[2]+proportion*(b[2]-a[2])]);
  }
  if(result.length!==2)return;
  const [left,right]=result.sort((a,b)=>a[0]-b[0]);
  return left[0]<right[0]?{left,right,group}:undefined;
}

/** Sample the visible extremities of one caster, accounting for faces in front of it. */
export function visibleScanExtents(projected, at, axis, group) {
  const slices=projected.flatMap(({points,group})=>{
    const intersection=intersectScan(points,at,axis,group);
    return intersection?[intersection]:[];
  });
  const matching=slices.filter(slice=>slice.group===group);
  if(!matching.length)return;
  const begin=Math.min(...matching.map(slice=>slice.left[0])),end=Math.max(...matching.map(slice=>slice.right[0]));
  const nearby=slices.filter(slice=>slice.right[0]>begin&&slice.left[0]<end);
  let minimum=Infinity,maximum=-Infinity;
  for(let x=Math.ceil(begin/step)*step;x<=end;x+=step){
    let depth=-Infinity,visible;
    for(const {left,right,group} of nearby){
      if(x<left[0]||x>right[0])continue;
      const current=left[1]+(right[1]-left[1])*(x-left[0])/(right[0]-left[0]);
      if(current>depth){depth=current;visible=group;}
    }
    if(visible===group){minimum=Math.min(x,minimum);maximum=Math.max(x,maximum);}
  }
  return Number.isFinite(minimum)?{minimum,maximum}:undefined;
}

/** Compare all signed, observable source samples, including those withheld from fitting. */
export function verifyCasterScanlines(glb,scene,reference,witnesses,tolerance) {
  const groups=frontCasterGroups(scene);
  const ownership=new Map((scene.solids??[]).map(part=>[part.id,part.groupId]));
  const projected=Array.from(readGlbTriangles(glb,scene)).flatMap(({partId,triangle})=>{
    const points=triangle.map(point=>project(reference.camera,point));
    return points.every(Boolean)?[{points,group:ownership.get(partId)}]:[];
  });
  const whole=reference.contours.flat(),values=axis=>whole.map(p=>p[axis]);
  const size=Math.min(...[0,1].map(axis=>Math.max(...values(axis))-Math.min(...values(axis))));
  const limitPx=size*tolerance,cache=new Map();
  const samples=witnesses.map(witness=>{
    const key=JSON.stringify([witness.side,witness.at,witness.axis]);
    if(!cache.has(key)){
      const group=groups?.[witness.side==='left'?0:1];
      cache.set(key,group&&visibleScanExtents(projected,witness.at,witness.axis==='horizontal'?0:1,group));
    }
    const actual=cache.get(key)?.[witness.boundary];
    const errorPx=actual===undefined?null:Math.abs(actual-witness.value);
    return {...witness,actualPx:actual,errorPx,pass:errorPx!==null&&errorPx<=limitPx};
  });
  const heldOut=samples.filter(mark=>mark.split==='held-out');
  return {limitPx,samples,heldOutCount:heldOut.length,heldOutPassed:heldOut.length>0&&heldOut.every(mark=>mark.pass),
    pass:heldOut.length>0&&samples.every(mark=>mark.pass)};
}
