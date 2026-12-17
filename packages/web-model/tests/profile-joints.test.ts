import {it,expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {makeGlb} from '../src/glb.js';
import {verifyGlbParts} from '../src/verify-glb.js';
import {checkProductionOverlaps} from '../src/production-overlap.js';
import {checkProduct} from '../src/product-checks.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';
import {verifyB3dParts} from '../src/verify-b3d.js';
import {framePoint} from '../src/frames.js';
import {profilesSeparated} from '../src/product-profile.js';
import {reviewProduct} from '../src/product-review.js';

const common={name:'Элемент',width:30,depth:20,materialId:'metal-aluminum-graphite'};
const node=[390,450,180];
const members=[
  {...common,id:'post',from:[390,0,180],to:node,endWidth:26},
  {...common,id:'foot',from:[83,0,180],to:node,width:19,endWidth:29},
  {...common,id:'upper',from:node,to:[390,700,180],endWidth:42},
  {...common,id:'arm',from:node,to:[570,700,180],width:26,endWidth:20,toCut:'y'},
];
const layout=(profiles:unknown[])=>webSpecSchema.parse({name:'Каркас',version:1,profiles});
it('два профиля под прямым углом имеют полный диагональный стык с общей наружной вершиной',()=>{
  const scene=compileScene(layout([
    {...common,id:'a',from:[20,100,50],to:[200,100,50],width:20},
    {...common,id:'b',from:[200,100,50],to:[200,320,50],width:20},
  ]));
  for(const s of scene.solids!){
    if(s.geometry.kind!=='extrusion')throw Error('Нет профиля');
    const points=s.geometry.contours[0].map(segment=>{
      if(segment.type!=='line')throw Error('Неожиданный тип реза');
      return framePoint(s.frame,[...segment.start,10]);
    });
    for(const [x,y] of [[190,110],[210,90]])
      expect(points.some(p=>Math.abs(p[0]-x)<.001&&Math.abs(p[1]-y)<.001&&Math.abs(p[2]-50)<.001)).toBe(true);
  }
  expect(profilesSeparated(scene.solids![0],scene.solids![1])).toBe(true);
});
it.skipIf(!hasB3dExporter)('стыкует четыре ветви в одной плоскости без разрывов, взаимопроникновения и выхода пят под пол',()=>{
  const spec=layout(members);
  const scene=compileScene(spec);
  expect(scene.bounds.min[1]).toBeCloseTo(0,5);
  expect(scene.bounds.max[1]).toBeCloseTo(700,5);
  expect(scene.solids).toHaveLength(4);
  for(const s of scene.solids!){
    if(s.geometry.kind!=='extrusion')throw Error('Требуется объёмный профиль');
    expect(s.geometry.contours[0].some(segment=>segment.type==='line'&&
      framePoint(s.frame,[...segment.start,10]).every((c,i)=>Math.abs(c-node[i])<.001))).toBe(true);
  }
  const glb=makeGlb(scene);
  for(const [i,part] of scene.solids!.entries())for(const other of scene.solids!.slice(i+1))
    expect(profilesSeparated(part,other)).toBe(true);
  const report=checkProduct(spec,scene,glb);
  for(const finding of checkProductionOverlaps(scene,glb).findings){
    expect(finding.volumeMm3).toBeLessThan(.01);
    expect(report.review.join(' ')).toContain(finding.partIds.join(' и '));
  }
  expect(report.profileConflicts).toEqual([]);
  verifyGlbParts(glb,scene);
  verifyB3dParts(exportB3dBytesForTest(scene),scene);
});
it('не считает пересекающиеся профили разделёнными',()=>{
  const spec=layout([{...members[0],fromCut:'square',toCut:'square'},
    {...members[1],fromCut:'y',toCut:'square'}]);
  const scene=compileScene(spec);
  expect(profilesSeparated(scene.solids![0],scene.solids![1])).toBe(false);
  expect(checkProduct(spec,scene).profileConflicts?.length).toBeGreaterThan(0);
});
it('сохраняет явно заданный прямой рез и сообщает ошибку опирания в расчёте',()=>{
  const spec=layout([{...members[1],fromCut:'square'},members[0]]);
  const scene=compileScene(spec);
  expect(scene.bounds.min[1]).toBeLessThan(0);
  expect(checkProduct(spec,scene).profileConflicts?.join(' ')).toMatch(/пол/iu);
});
it('не скрывает столкновение профиля с отдельной панелью',()=>{
  const spec=webSpecSchema.parse({...layout([members[0]]),panels:[
    {id:'p',name:'Перемычка',plane:'xy',thickness:18,uSize:840,vSize:130,y:290,z:174,materialId:'board-oak'}]});
  const report=checkProduct(spec,compileScene(spec));
  expect(report.profileConflicts?.join(' ')).toContain('post/solid');
  expect(report.profileConflicts?.join(' ')).toContain('p/panel');
  expect(report.modelStatus).toBe('review');
});

it('передаёт фактические конфликты на исправление, даже если проверяющий счёл силуэт похожим',async()=>{
  const spec=layout([{...members[0],toCut:'square'},{...members[1],toCut:'square'}]);
  const scene=compileScene(spec),report=checkProduct(spec,scene);
  const result=await reviewProduct({scene,glb:makeGlb(scene),instruction:'Собрать опору',references:[],
    profileConflicts:report.profileConflicts,signal:new AbortController().signal},async()=>({
      role:'assistant',content:JSON.stringify({verdict:'match',compared:[],observations:['Вид совпадает'],differences:[]})}));
  expect(result.verdict).toBe('different');
  expect(result.differences.join(' ')).toContain('foot/solid');
});
