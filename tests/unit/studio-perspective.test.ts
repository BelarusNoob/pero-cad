import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {BoxGeometry,Mesh,Raycaster,Vector2,Vector3} from 'three';
import {createViewCamera,PerspectiveFrame,lineThreshold} from '../../apps/frontend/src/scene/perspective.js';
import {OrbitMemory} from '../../apps/frontend/src/scene/artifact-inspect.js';

it('обе сцены используют одну перспективную камеру без коррекции азимута',()=>{
  for(const name of ['FurnitureView.tsx','ArtifactView.tsx']){
    const source=readFileSync(new URL('../../apps/frontend/src/scene/'+name,import.meta.url),'utf8');
    expect(source).toContain('createViewCamera(');
    expect(source).not.toMatch(/syncViewCamera|OrthographicCamera|camera\.fov\s*=/);
  }
  expect(createViewCamera(2000).isPerspectiveCamera).toBe(true);
});

it.each([[1200,349,240],[1800,800,750]])('дальняя кромка короче ближней, изделие %i × %i × %i мм', (width,depth,height)=>{
  const camera=createViewCamera(Math.hypot(width,depth,height));
  const center=new Vector3(0,height/2,0);
  camera.position.copy(center).add(new Vector3(0,0,width*1.6));
  camera.lookAt(center);camera.updateMatrixWorld();
  const mesh=new Mesh(new BoxGeometry(width,height,depth));
  mesh.position.copy(center);mesh.updateMatrixWorld();
  const frame=new PerspectiveFrame(camera,center,[mesh]);
  for(const [w,h] of [[1366,768],[390,844]]){
    frame.resize(w,h,w<=780);
    expect(camera.fov).toBe(45);
    expect(camera.projectionMatrix.elements[5]).toBeCloseTo(2.41421356);
    expect(camera.projectionMatrix.elements.filter((_,i)=>i%4===3)).toEqual([0,0,-1,0]);
    const distance=camera.position.distanceTo(center);
    for(const angle of [0,.5,1.114,4,12,89,90,90.01,123,180,270]){
      const azimuth=angle*Math.PI/180, elevation=Math.PI/12;
      camera.position.setFromSphericalCoords(distance,Math.PI/2-elevation,azimuth).add(center);
      camera.lookAt(center);camera.updateMatrixWorld();
      expect(camera.position.distanceTo(center)).toBeCloseTo(distance,8);
      expect(Math.sin(azimuth)).toBeCloseTo(camera.matrixWorld.elements[8]/Math.cos(elevation),10);
    }
    const edge=(x:number)=>new Vector3(x,height,-depth/2).project(camera).distanceTo(
      new Vector3(x,height,depth/2).project(camera));
    const a=width/2*Math.cos(Math.PI/12),d=distance-height/2*Math.sin(Math.PI/12);
    expect(edge(width/2)).toBeLessThan(edge(-width/2));
    expect(edge(width/2)/edge(-width/2)).toBeCloseTo((d-a)/(d+a),8);
  }
});

it('вписывает ближние углы и ход ящика без смещения центра закрытой Г-образной модели',()=>{
  const camera=createViewCamera(1400),center=new Vector3(0,350,0);
  camera.position.copy(center).add(new Vector3(1300,620,3000));camera.lookAt(center);
  const a=new Mesh(new BoxGeometry(500,700,400)),b=new Mesh(new BoxGeometry(450,280,250));
  a.position.set(-180,350,-480);b.position.set(460,280,330);
  for(const m of [a,b])m.updateMatrixWorld();
  const frame=new PerspectiveFrame(camera,center,[a,b]);
  b.position.z+=460;b.updateMatrixWorld();
  frame.includeTravel([b]);
  b.position.z-=460;b.updateMatrixWorld();
  for(const [w,h] of [[390,733],[780,320],[320,520]]){
    frame.resize(w,h,true);
    const points=(mesh:Mesh)=>{
      const position=mesh.geometry.attributes.position;
      return Array.from({length:position.count},(_,i)=>
        new Vector3().fromBufferAttribute(position,i).applyMatrix4(mesh.matrixWorld).project(camera));
    };
    const closed=[...points(a),...points(b)];
    for(const axis of ['x','y'] as const){
      const p=closed.map(v=>v[axis]);
      expect(Math.abs(Math.max(...p)+Math.min(...p))*(axis==='x'?w:h)/4).toBeLessThan(.5);
    }
    b.position.z+=460;b.updateMatrixWorld();
    for(const v of [...closed,...points(b)]){
      expect(Math.abs(v.x)).toBeLessThanOrEqual(.901);
      expect(Math.abs(v.y)).toBeLessThan(.83);
      expect(Math.abs(v.z)).toBeLessThan(1);
    }
    b.position.z-=460;b.updateMatrixWorld();
  }
});

it('зум меняет расстояние, сдвиг не смещает центр вращения, выбор совпадает с видимым',()=>{
  const center=new Vector3(),camera=createViewCamera(1500);
  camera.position.z=3400;camera.lookAt(center);
  const mesh=new Mesh(new BoxGeometry(1200,349,240));
  const frame=new PerspectiveFrame(camera,center,[mesh]);
  frame.resize(1000,700,false);
  const distance=camera.position.length(),target=new Vector3(20,30,0);
  camera.position.add(target);frame.keepPivot(target);
  expect(target).toEqual(center);
  expect(camera.position.length()).toBeCloseTo(distance);
  const before=frame.pan.clone(),tolerance=lineThreshold(camera,700,distance);
  frame.zoomStep('zoom-in');
  expect(camera.position.length()).toBeCloseTo(distance/1.18);
  expect(camera.fov).toBe(45);
  expect(camera.zoom).toBe(1);
  expect(lineThreshold(camera,700,camera.position.length())).toBeCloseTo(tolerance/1.18);
  const projected=center.clone().project(camera),ray=new Raycaster();
  ray.setFromCamera(new Vector2(projected.x,projected.y),camera);
  expect(ray.ray.distanceToPoint(center)).toBeLessThan(1e-6);
  frame.resize(1366,810,false);
  expect(frame.zoom).toBeCloseTo(1.18);
  expect(frame.pan).toEqual(before);
  for(let i=0;i<80;i++)frame.zoomStep('zoom-in');
  expect(camera.position.length()).toBeCloseTo(frame.minDistance);
  expect(camera.position.length()).toBeGreaterThan(Math.hypot(600,349/2,120)+camera.near);
  frame.reset();
  expect(frame.zoom).toBeCloseTo(1);
  expect(frame.pan.length()).toBe(0);
});

it('возврат к изделию восстанавливает независимые масштаб и сдвиг',()=>{
  const orbit=new OrbitMemory(),size=new Vector3(500,800,400),pan=new Vector2(-40,17);
  orbit.save('item',size,'front',new Vector3(0,400,3000),new Vector3(0,400,0),1.18,pan);
  pan.set(0,0);
  const saved=orbit.restore('item',size)!;
  expect(saved.zoom).toBe(1.18);
  expect(saved.pan.toArray()).toEqual([-40,17]);
  expect(orbit.restore('other',size)).toBeUndefined();
});
