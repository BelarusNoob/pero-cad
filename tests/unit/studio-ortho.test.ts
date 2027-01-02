import {expect,it} from 'vitest';
import {OrthographicCamera, Vector2, Vector3} from 'three';
import {fitExtent,frameOrtho,keepPivot,zoomStep,lineThreshold} from '../../apps/frontend/src/scene/ortho.js';
import {OrbitMemory} from '../../apps/frontend/src/scene/artifact-inspect.js';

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
