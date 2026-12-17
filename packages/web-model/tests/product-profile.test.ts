import {it,expect} from 'vitest';
import {webSpecSchema} from '../src/spec.js';
import {compileScene} from '../src/scene.js';
import {editExisting} from '../src/edit-plan.js';
import {framePoint} from '../src/frames.js';
import {makeGlb} from '../src/glb.js';
import {verifyGlbParts} from '../src/verify-glb.js';
import {verifyB3dParts} from '../src/verify-b3d.js';
import {exportB3dBytesForTest,hasB3dExporter} from './b3d-test-helper.js';
import {resolveProduct} from '../src/product-parameters.js';

const leg={id:'inclined',name:'Наклонная стойка',from:[50,0,45],to:[50,485,324],width:18,endWidth:31,
  depth:24,fromCut:'y',toCut:'y',materialId:'metal-aluminum-graphite'};
const base=(extra:Record<string,unknown>={})=>webSpecSchema.parse({name:'Каркас',version:1,profiles:[{...leg,...extra}]});

it.skipIf(!hasB3dExporter)('строит и выгружает наклонную коническую в одной плоскости стойку с горизонтальными площадками',()=>{
  const scene=compileScene(base());
  const part=scene.solids![0];
  expect(part.id).toBe('inclined/solid');
  expect(part.min[1]).toBeCloseTo(0,6);expect(part.max[1]).toBeCloseTo(485,6);
  expect(part.min[0]).toBeCloseTo(38,6);expect(part.max[0]).toBeCloseTo(62,6);
  if(part.geometry.kind!=='extrusion')throw Error('Нет профиля');
  const corners=part.geometry.contours[0].map(s=>{if(s.type!=='line')throw Error('Требуется прямой рез');return framePoint(part.frame,[...s.start,12]);});
  for(const [h,z] of [[0,45],[485,324]]){
    const pair=corners.filter(p=>Math.abs(p[1]-h)<1e-6);
    expect(pair).toHaveLength(2);expect((pair[0][2]+pair[1][2])/2).toBeCloseTo(z,6);
  }
  verifyGlbParts(makeGlb(scene),scene);
  verifyB3dParts(exportB3dBytesForTest(scene),scene);
});

it('вычисляет рез на полу и на вертикальной плоскости без смещения оси',()=>{
  const scene=compileScene(base({from:[10,0,120],to:[260,430,120],fromCut:'y',toCut:'x'}));
  const body=scene.solids![0];
  expect(body.min[1]).toBeCloseTo(0,6);expect(body.max[0]).toBeCloseTo(260,6);
  expect(body.min[2]).toBeCloseTo(108,6);expect(body.max[2]).toBeCloseTo(132,6);
});

it('сохраняет id и соседний профиль при правке точки через обычную операцию CAD',()=>{
  const spec=webSpecSchema.parse({name:'Рама',version:1,profiles:[
    leg,{...leg,id:'top',from:[50,485,324],to:[50,710,70],endWidth:19}]});
  const before=compileScene(spec);
  const updated=editExisting(spec,{operations:[{action:'setParameters',target:{kind:'profile',id:'inclined'},params:{from:[50,0,-80]}}]});
  expect(updated.scene.solids?.map(p=>p.id)).toEqual(before.solids?.map(p=>p.id));
  expect(updated.scene.solids![0].min[2]).toBeLessThan(-80);
  expect(updated.scene.solids![1]).toEqual(before.solids![1]);
  expect(spec.profiles![0].from).toEqual(leg.from);
});

it('пересчитывает конечную точку по высоте расположения панели и округляет до 0,1 мм',()=>{
  const spec=webSpecSchema.parse({...base(),panels:[{id:'p',name:'Верх',plane:'xz',uSize:550,vSize:500,y:531.27,thickness:18,materialId:'board-oak'}]});
  const result=resolveProduct({spec,rules:[{target:'inclined.to.1',terms:[{source:'p.y',factor:1}],offsetMm:0}],instruction:''});
  expect(result.scene.solids![0].max[1]).toBeCloseTo(531.3,6);
  expect(result.parameters['inclined.to.1']).toMatchObject({value:531.3,source:'calculated'});
});

it('сохраняет центры концов, ширину и глубину прямой поперечины в трёхмерном пространстве',()=>{
  const scene=compileScene(base({from:[120,22,10],to:[560,48,77],endWidth:18,fromCut:'square',toCut:'square'}));
  const part=scene.solids![0];
  if(part.geometry.kind!=='extrusion')throw Error('Нет профиля');
  const start=framePoint(part.frame,[9,12,0]),end=framePoint(part.frame,[9,12,part.geometry.height]);
  start.forEach((v,i)=>expect(v).toBeCloseTo([120,22,10][i],6));
  end.forEach((v,i)=>expect(v).toBeCloseTo([560,48,77][i],6));
});

it('отклоняет вырожденные и геометрически несовместимые резы',()=>{
  expect(()=>compileScene(base({to:leg.from}))).toThrow(/длин|точк/iu);
  expect(()=>compileScene(base({to:[50,0,325]}))).toThrow(/рез|плоскост/iu);
  expect(()=>compileScene(base({from:[0,0,0],to:[100,100,100],fromCut:'x',toCut:'y'}))).toThrow(/плоскост|рез/iu);
});
