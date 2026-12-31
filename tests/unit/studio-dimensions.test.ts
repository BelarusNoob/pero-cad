import {expect,it} from 'vitest';
import type {Scene} from '../../packages/web-model/src/spec.js';
import {measuredSizes,panelBounds} from '../../studio/kernel/dimensions.js';

function mounted():Scene{
  return {
    units:'mm',name:'Секция',modules:[{id:'m',name:'Секция'}],materials:[],
    bounds:{min:[-40.0004,-10,-42.3454],max:[620.0004,320,504.0002]},
    panels:[
      {id:'front',moduleId:'m',name:'Фасад',materialId:'oak',plane:'xy',role:'front',edges:[],holes:[],
        min:[-30.0004,15,-16.0004],max:[470.0004,305,1.9996]},
      {id:'side',moduleId:'m',name:'Стенка',materialId:'oak',plane:'yz',role:'loose',edges:[],holes:[],
        min:[100,10,4],max:[118,310,504.0002]},
    ],
    solids:[{id:'leg',moduleId:'m',name:'Опора',materialId:'oak',min:[-40.0004,-10,0],max:[-20.0004,10,50],
      frame:{origin:[-30.0004,0,0],rotation:[0,0,0,1]},geometry:{kind:'revolution',height:50,bottomRadius:10,topRadius:10}}],
    previewParts:[{id:'handle',moduleId:'m',name:'Скоба',materialId:'metal',role:'fastener',appearanceEditable:false,
      min:[20,285,-42.3454],max:[620.0004,320,-16.0004]}],
  };
}

it('считает Ш, Г, В по мировым границам плит с фасадом и округляет только разность координат',()=>{
  const scene=mounted();
  const copy=structuredClone(scene);
  const bounds=panelBounds(scene);
  expect(bounds).toEqual({min:[-30.0004,10,-16.0004],max:[470.0004,310,504.0002]});
  expect(measuredSizes(scene)).toEqual({
    overall:{widthMm:660.001,depthMm:546.346,heightMm:330},
    panels:{widthMm:500.001,depthMm:520.001,heightMm:300},
  });
  // Передвинутый крепёж меняет только полный размер.
  scene.bounds.min[2]=-66;
  scene.previewParts![0].min[2]=-66;
  expect(measuredSizes(scene).overall.depthMm).toBe(570);
  expect(measuredSizes(scene).panels).toEqual(measuredSizes(copy).panels);
  expect(bounds).toEqual(panelBounds(copy));
});

it('не подменяет отсутствующие или повреждённые панели габаритами тел, фурнитуры либо оставшихся плит',()=>{
  const scene=mounted();
  const source=scene.panels[1];
  for(const sample of [
    {...scene,panels:[]},{...scene,unresolvedB3dBendThickness:1},
    ...[[0,0,0],[100,310,504],[NaN,310,504],[118,NaN,504],[118,310,Infinity],[118,310],[118,310,504,1]].map(max=>({
      ...scene,panels:[scene.panels[0],{...source,max:max as Scene['bounds']['max']}],
    })),
  ]){
    expect(panelBounds(sample)).toBeUndefined();
    expect(measuredSizes(sample)).toEqual({overall:{widthMm:660.001,depthMm:546.346,heightMm:330}});
  }
});

it('не выдаёт агенту некорректный общий размер даже при известных плитах',()=>{
  const scene=mounted();
  scene.bounds.max[2]=Number.NaN;
  expect(()=>measuredSizes(scene)).toThrow(/габарит/);
});
