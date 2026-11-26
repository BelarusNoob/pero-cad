import { rotateY, yawMatrix } from '@bazis/geometry';
import { expect, it } from 'vitest';
import { resolveKitchenCornerMotions } from '../src/kitchen-corner-motions.js';
import { nominalKitchenPull } from '../src/kitchen-fast-assembly.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';

it.each([0,90] as const)('разрешает физическое примыкание на повороте %s° и проверяет движение каждой оставшейся створки',angle=>{
  const lower={id:'window',name:'Ряд у окна',kind:'lower' as const};
  const tall={id:'tall',name:'Пеналы',kind:'tall' as const};
  const spec=webSpecSchema.parse({version:1,name:'Два перпендикулярных ряда',modules:[
    {id:'blocked',name:'Глухой возврат',width:550,height:940,depth:620,yaw:0,z:900,plinth:100,doors:1,kitchenRow:tall},
    {id:'adjacent',name:'Нижнее отделение пенала',width:560,height:725,depth:620,yaw:0,x:550,z:900,plinth:100,doors:1,kitchenRow:tall},
    {id:'under-window',name:'Последняя секция',width:700,height:900,depth:560,yaw:270,x:560,z:200,
      plinth:100,doors:1,kitchenRow:lower,countertop:true,worktopThickness:20,frontHandle:nominalKitchenPull(700)},
  ]});
  const matrix=yawMatrix(angle);
  for(const module of spec.modules){
    [module.x,module.y,module.z]=rotateY([module.x,module.y,module.z],matrix);
    module.yaw=((module.yaw+angle)%360) as typeof module.yaw;
  }
  const baseline=compileScene(spec);
  expect(baseline.motionWarnings?.map(w=>w.motionId)).toEqual(expect.arrayContaining(['blocked/door-0','adjacent/door-0']));
  const {spec:repaired,scene,notes}=resolveKitchenCornerMotions(spec);
  expect(scene.motionWarnings??[]).toEqual([]);
  expect(notes).toHaveLength(2);
  const original=baseline.panels.find(part=>part.id==='blocked/door-0')!;
  const fixed=scene.panels.find(part=>part.moduleId==='blocked'&&part.role==='fixed-fascia');
  expect(fixed?.materialId).toBe(original.materialId);
  for(const corner of ['min','max'] as const)for(let i=0;i<3;i++)expect(fixed?.[corner][i]).toBeCloseTo(original[corner][i],7);
  expect(scene.motions?.some(motion=>motion.id==='blocked/door-0')).toBe(false);
  const hinged=scene.motions?.find(motion=>motion.id==='adjacent/door-0');
  expect(hinged?.tracks[0]).toMatchObject({type:'hinge',axis:[0,1,0],angleDegrees:-90});
  expect(scene.panels.filter(part=>part.moduleId==='under-window')).toEqual(baseline.panels.filter(part=>part.moduleId==='under-window'));
  expect(resolveKitchenCornerMotions(repaired).spec).toBe(repaired);
  expect(spec.modules[0].doors).toBe(1);
});

it('у высокой пары сохраняет две работающие верхние створки и закрывает только нижнюю недоступную часть',()=>{
  const spec=webSpecSchema.parse({version:1,name:'Высокая колонна и столешница',modules:[
    {id:'column',name:'Высокий шкаф',width:910,height:2300,depth:650,z:1000,plinth:100,doors:2,
      kitchenRow:{id:'tall',name:'Пеналы',kind:'tall'}},
    {id:'window-bay',name:'Нижний шкаф',width:700,height:920,depth:620,yaw:270,x:620,z:300,plinth:100,doors:1,
      countertop:true,worktopThickness:20,kitchenRow:{id:'lower',name:'Нижний ряд',kind:'lower'}},
  ]});
  expect(compileScene(spec).motionWarnings?.length).toBe(2);
  const {scene}=resolveKitchenCornerMotions(spec);
  expect(scene.motionWarnings??[]).toEqual([]);
  const fixed=scene.panels.filter(part=>part.moduleId==='column'&&part.role==='fixed-fascia');
  const upper=scene.panels.filter(part=>part.moduleId==='column'&&part.role==='front');
  expect(fixed.map(part=>part.max[1])).toEqual([918,918]);
  expect(upper.map(part=>part.min[1])).toEqual([922,922]);
  const pivots=scene.motions?.filter(motion=>motion.tracks.some(track=>track.partIds.some(id=>upper.some(part=>part.id===id))));
  expect(pivots?.map(motion=>motion.tracks[0]).map(track=>track.type==='hinge'&&track.angleDegrees)).toEqual([90,-90]);
});

it('оставляет полки и корпус, когда освободить можно только часть перекрытой сбоку створки',()=>{
  const spec=webSpecSchema.parse({version:1,name:'Частично закрытый пенал',modules:[
    {id:'storage',name:'Хранение',width:870,height:942,depth:640,x:430,z:900,plinth:100,doors:2,shelves:2,
      kitchenRow:{id:'tall',name:'Пеналы',kind:'tall'}},
    {id:'window',name:'Шкаф у окна',width:700,height:900,depth:620,yaw:270,x:620,z:200,plinth:100,doors:1,
      countertop:true,worktopThickness:20,kitchenRow:{id:'lower',name:'Нижний ряд',kind:'lower'}},
  ]});
  const prior=compileScene(spec);
  const result=resolveKitchenCornerMotions(spec);
  expect(prior.motionWarnings?.some(warning=>warning.motionId==='storage/door-0')).toBe(true);
  expect(result.scene.motionWarnings??[]).toEqual([]);
  const sideRetained=result.scene.panels.find(part=>part.moduleId==='storage'&&part.role==='fixed-fascia')!;
  const first=result.scene.panels.find(part=>part.moduleId==='storage'&&part.role==='front'&&part.name.endsWith('1'))!;
  const original=prior.panels.find(part=>part.id==='storage/door-0')!;
  expect(sideRetained.min).toEqual(original.min);
  expect(first.min[0]-sideRetained.max[0]).toBeCloseTo(4,5);
  expect(first.max).toEqual(original.max);
  expect(first.materialId).toBe(original.materialId);
  const shelving=(scene:typeof prior)=>scene.panels.filter(part=>part.moduleId==='storage'&&part.role==='shelf');
  expect(shelving(result.scene)).toEqual(shelving(prior));
  const authored=structuredClone(spec);
  authored.modules[0].hingeSides=['left','right'];
  expect(resolveKitchenCornerMotions(authored).spec).toBe(authored);
});
