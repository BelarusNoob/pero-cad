import {expect,it} from 'vitest';
import {BoxGeometry,Group,Mesh,OrthographicCamera, Vector2, Vector3} from 'three';
import {readFileSync} from 'node:fs';
import {createViewCamera,syncViewCamera,fitExtent,frameOrtho,keepPivot,zoomStep,lineThreshold,projectBounds,phoneFrame} from '../../apps/frontend/src/scene/ortho.js';
import {OrbitMemory} from '../../apps/frontend/src/scene/artifact-inspect.js';

it('в обеих сценах фронтенда используется только общая ортографическая камера',()=>{
  for(const file of ['FurnitureView.tsx','ArtifactView.tsx']){
    const source=readFileSync(new URL('../../apps/frontend/src/scene/'+file,import.meta.url),'utf8');
    expect(source).not.toMatch(/PerspectiveCamera|\.fov\b/);
    expect(source).toContain('createViewCamera(');
  }
  for(const file of ['Desk.tsx','ProofViewer.tsx']){
    const source=readFileSync(new URL('../../apps/frontend/src/'+file,import.meta.url),'utf8');
    expect(source).not.toContain('Перспектива');
  }
});

it('у столешницы 1800 × 800 мм при взгляде почти сбоку обе пары кромок параллельны и равны',()=>{
  const orbit=createViewCamera(18000),camera=orbit.clone();
  const tilt=18.05*Math.PI/180, azimuth=1.114*Math.PI/180;
  const origin=new Vector3(0,375,0);
  orbit.position.set(Math.cos(tilt)*Math.cos(azimuth),Math.sin(tilt),Math.cos(tilt)*Math.sin(azimuth))
    .multiplyScalar(4200).add(origin);
  orbit.lookAt(origin);
  const original=orbit.position.clone();
  for(const [w,h,zoom] of [[1107,953,1],[390,844,1.18],[1440,900,2]]){
    orbit.zoom=zoom;
    frameOrtho(orbit,new Vector2(1800,1200),w,h,new Vector2(32,-19));
    syncViewCamera(camera,orbit,origin);
    expect(orbit.position).toEqual(original);
    expect(camera.position.y).toBe(orbit.position.y);
    expect(camera.position.distanceTo(origin)).toBeCloseTo(4200);
    expect(camera.zoom).toBe(zoom);
    expect(camera.view).toEqual(orbit.view);
    expect(camera.projectionMatrix.elements.filter((_,i)=>i%4===3)).toEqual([0,0,0,1]);
    const point=(x:number,z:number)=>{
      const p=new Vector3(x,750,z).project(camera);
      return new Vector2(p.x*w/2,p.y*h/2);
    };
    const near=point(900,400).sub(point(900,-400));
    const far=point(-900,400).sub(point(-900,-400));
    expect(near.length()).toBeGreaterThan(0);
    expect(near.y).toBeCloseTo(0,8);
    expect(near.distanceTo(far)).toBeLessThan(1e-8);
    const left=point(900,-400).sub(point(-900,-400));
    const right=point(900,400).sub(point(-900,400));
    expect(left.length()).toBeGreaterThan(0);
    expect(left.x).toBeCloseTo(0,8);
    expect(left.distanceTo(right)).toBeLessThan(1e-8);
  }
});

it('плавно выходит из осевого положения мелкими шагами в обе стороны без потери наклона',()=>{
  const orbit=new OrthographicCamera(),camera=orbit.clone();
  const origin=new Vector3(90,-45,72);
  const rad=Math.PI/180;
  for(const axis of [0,90,180,270])for(const sign of [-1,1]){
    let prev=0;
    for(let i=0;i<=80;i++){
      const degrees=i/10;
      const yaw=(axis+sign*degrees)*rad;
      orbit.position.copy(origin).add(new Vector3(420*Math.sin(yaw),133,420*Math.cos(yaw)));
      orbit.lookAt(origin);
      syncViewCamera(camera,orbit,origin);
      const offset=camera.position.clone().sub(origin);
      const visible=Math.atan2(offset.x,offset.z)-axis*rad;
      const delta=Math.atan2(Math.sin(visible),Math.cos(visible))*sign/rad;
      if(degrees<=1.5)expect(delta).toBeCloseTo(0,8);
      if(degrees>1.5)expect(delta).toBeGreaterThan(prev);
      if(degrees>=6)expect(delta).toBeCloseTo(degrees,8);
      expect(delta-prev).toBeLessThan(.21);
      prev=delta;
    }
  }
  for(const radius of [0,1e-5]){
    orbit.position.set(radius,4200,radius/100).add(origin);
    orbit.lookAt(origin);
    syncViewCamera(camera,orbit,origin);
    expect(camera.matrixWorldInverse.elements.every(Number.isFinite)).toBe(true);
  }
});

it('равняет видимые края Г-образного изделия на телефоне и отдельно вписывает ход двери',()=>{
  const camera=new OrthographicCamera(-1,1,1,-1,.1,10000);
  camera.position.set(2000,1100,3500);
  camera.lookAt(0,0,0);
  camera.updateMatrixWorld();
  const root=new Group();
  const body=new Mesh(new BoxGeometry(500,700,400)),wing=new Mesh(new BoxGeometry(450,280,250));
  body.position.set(-180,70,-480);
  wing.position.set(460,-220,330);
  root.add(body,wing);
  root.updateMatrixWorld();
  const closed=projectBounds(camera,[body,wing]);
  const travel=closed.clone();
  travel.expandByPoint(new Vector3(-1150,-970,0));
  const phone=phoneFrame(closed,travel);
  const pan=new Vector2(),extent=new Vector2(2600,2600);
  const project=(point:Vector3)=>point.clone().applyMatrix4(camera.projectionMatrix);
  for(const [w,h] of [[390,733],[780,320]]){
    frameOrtho(camera,extent,w,h,pan,phone);
    const min=project(closed.min),max=project(closed.max);
    expect(min.x+max.x).toBeCloseTo(0);
    expect(min.y+max.y).toBeCloseTo(0);
    expect(project(travel.min).x).toBeGreaterThanOrEqual(-.91);
    expect(project(travel.min).y).toBeGreaterThan(-1);
    expect(project(travel.max).x).toBeLessThanOrEqual(.91);
  }
  // При ручном сдвиге и увеличении не теряем исходный центр проекции.
  camera.zoom=1.18;
  pan.set(37,-16);
  frameOrtho(camera,extent,390,733,pan,phone);
  const mid=project(closed.getCenter(new Vector3()));
  expect(mid.x*195).toBeCloseTo(-37);
  expect(mid.y*733/2).toBeCloseTo(-16);
  frameOrtho(camera,extent,781,733,new Vector2());
  expect(camera.left+camera.right).toBe(0);
  expect(camera.top+camera.bottom).toBe(0);
});

it('глубина не меняет длину, а ход механизма участвует в начальном виде',()=>{
  const camera=new OrthographicCamera(-1,1,1,-1,1,10000);
  camera.position.z=3000;
  const extent=fitExtent(camera,[new Vector3(300,100,0),new Vector3(-600,-120,900)]);
  expect(extent.toArray()).toEqual([1200,240]);
  frameOrtho(camera,extent,1000,700,new Vector2());
  const span=(z:number)=>new Vector3(600,0,z).project(camera).x-new Vector3(-600,0,z).project(camera).x;
  expect(span(0)).toBeCloseTo(1.8);
  expect(span(900)).toBeCloseTo(span(0));
  const tolerance=lineThreshold(camera,700);
  camera.zoom=zoomStep(camera.zoom,'zoom-in');
  expect(camera.zoom).toBeCloseTo(1.18);
  expect(lineThreshold(camera,700)).toBeCloseTo(tolerance/1.18);
  expect(zoomStep(camera.zoom,'zoom-out')).toBeCloseTo(1);
});

it('панорамирование смещает изображение, вращение остаётся вокруг центра корпуса',()=>{
  const camera=new OrthographicCamera(-1,1,1,-1,1,10000);
  const pivot=new Vector3(0,200,0),target=pivot.clone().add(new Vector3(20,30,0));
  const pan=new Vector2(),extent=new Vector2(900,200);
  camera.position.copy(target).add(new Vector3(0,0,3000));
  camera.zoom=2;
  frameOrtho(camera,extent,1000,700,pan);
  const pos=()=>{camera.updateMatrixWorld();return pivot.clone().project(camera)};
  const before=pos();
  keepPivot(camera,pivot,target,pan);
  expect(target).toEqual(pivot);
  expect(pan.toArray()).toEqual([40,-60]);
  expect(pos().x).toBeCloseTo(before.x);
  expect(pos().y).toBeCloseTo(before.y);
  camera.position.set(3000,200,0);camera.lookAt(pivot);
  expect(pos().x).toBeCloseTo(before.x);
  expect(pos().y).toBeCloseTo(before.y);
  frameOrtho(camera,extent,1400,850,pan);
  expect(pos().x*700).toBeCloseTo(-40);
  expect(pos().y*425).toBeCloseTo(-60);
  expect(camera.zoom).toBe(2);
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
