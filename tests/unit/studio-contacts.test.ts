import {expect,it} from 'vitest';
import {rectangle,transformPath} from '../../packages/web-model/src/contours.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import type {Scene,ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';
import {measureContacts} from '../../studio/kernel/contacts.js';

function part(id:string,min:Vec3,max:Vec3,plane:ScenePanel['plane']='xz'):ScenePanel{
  return {id:'mesh/'+id,sourcePartId:id,moduleId:'m',name:'Плита',role:'loose',plane,
    materialId:'oak',min,max,holes:[],edges:[]};
}
function scene(...panels:ScenePanel[]):Scene{
  return {name:'Проверка',units:'mm',panels,modules:[{id:'m',name:'Узел'}],
    materials:[{id:'oak',name:'Дуб',kind:'board',unit:'м²',thickness:18,color:'#AD826C'}],
    bounds:{min:[0,0,0],max:[600,800,400]}};
}
const measure=(s:Scene)=>measureContacts(s,makeGlb(s));

it('измеряет опирание на плоскость под плитой и исключает площадку над сквозным вырезом',()=>{
  const lid=part('lid',[0,600,0],[600,618,400]);
  lid.contours=[rectangle(600,400),transformPath(rectangle(140,90),([x,z])=>[x+20,z+20])];
  const test=scene(lid,part('a',[30,0,30],[70,600,70],'xy'),part('b',[140,0,30],[180,600,70],'xy'));
  const r=measure(test);
  expect(r.coverage).toBe('checked');
  expect(r.examined).toBe(2);
  expect(r.pairs).toEqual([{axis:'y',partIds:['b','lid'],areaMm2:expect.closeTo(800,1),gapMm:0}]);
  expect(r.unconnected).toEqual([]);
});

it('различает заднее и боковое примыкание, одиночную деталь и отдельную неподвижную группу',()=>{
  const test=scene(
    part('back',[0,0,100],[100,100,118],'xy'),part('side',[100,0,0],[118,100,100],'yz'),
    part('shelf',[0,0,0],[100,18,100]),part('free',[44,240,20],[60,258,84]),
    part('a',[180,0,0],[220,18,80]),part('b',[180,18,0],[220,36,80]),
    part('runner',[200,280,0],[220,298,80]),part('front',[200,298,0],[220,316,80]),
    part('door',[300,0,0],[400,400,18],'xy'),
  );
  test.motions=[{id:'one',label:'Свободная',kind:'drawer',base:0,
    tracks:[{type:'slide',partIds:['mesh/runner','mesh/front'],offset:[0,0,-80]}]},
    {id:'two',label:'Ручка',kind:'door',base:0,
      tracks:[{type:'hinge',partIds:['mesh/door'],angleDegrees:90,axis:[0,1,0],pivot:[300,0,0]}]}];
  const r=measure(test);
  expect(r.unconnected).toEqual(['free']);
  expect(r.islands).toContainEqual(['a','b']);
  expect(r.islands?.flat()).not.toContain('runner');
  expect(r.pairs).toContainEqual({axis:'z',partIds:['shelf','back'],areaMm2:expect.closeTo(1800,1),gapMm:0});
  expect(r.pairs).toContainEqual({axis:'x',partIds:['shelf','side'],areaMm2:expect.closeTo(1800,1),gapMm:0});
  expect(measure(scene(part('solo',[0,0,0],[100,18,80]))).unconnected).toEqual([]);
});

it('не засчитывает зазор, проникновение и касание ребром как площадку опирания',()=>{
  const lid=part('top',[0,600,0],[600,618,400]);
  const test=scene(lid,part('lower',[0,0,0],[30,599.95,30],'xy'),
    part('raised',[50,0,0],[80,600.02,30],'xy'),part('rim',[600,0,0],[620,600,30],'xy'));
  const r=measure(test);
  expect(r.pairs).toEqual([]);
  expect(r.unconnected).toEqual([]);
});

it('не приписывает контакт чужому ID, не исключает опоры при повреждённой или неполной сетке',()=>{
  const base=part('base',[0,0,0],[100,18,80]);
  const top=part('top',[0,18,0],[100,36,80]);
  const other=part('other',[200,18,0],[300,36,80]);
  const s=scene(base,top,other);
  const bytes=makeGlb(s);
  for(const id of ['base',undefined]){
    top.sourcePartId=id;
    const r=measureContacts(s,bytes);
    expect(r.coverage).not.toBe('checked');
    expect(r.notes.length).toBeGreaterThan(0);
    expect(r.pairs).toEqual([]);
    expect(r.unconnected).toEqual([]);
  }
  top.sourcePartId='top';
  expect(measureContacts(s,Buffer.from('bad'))).toMatchObject({coverage:'unavailable',pairs:[],unconnected:[]});
  expect(measureContacts(s,makeGlb(scene(base,top)))).toMatchObject({coverage:'unavailable',unconnected:[]});
  expect(measure({...s,unresolvedB3dFasteners:1})).toMatchObject({coverage:'partial',unconnected:[]});
});

it('не делает выводов об изоляции после исчерпания бюджета сравнения на плотной сборке',()=>{
  const pile=Array.from({length:450},(_,i)=>part('stack-'+i,[0,0,0],[100,18,80]));
  const r=measure(scene(...pile,part('remote',[200,0,0],[300,18,80])));
  expect(r.coverage).toBe('partial');
  expect(r.notes.join(' ')).toMatch(/объём|предел|ограничен/);
  expect(r.unconnected).toEqual([]);
});

it('не считает боковую касательную цилиндра площадкой, измеряет его плоский торец',()=>{
  const s=scene(part('edge',[11,8,0],[29,12,100],'yz'),part('cap',[8,8,100],[11,12,118],'xy'));
  s.solids=[{id:'mesh/stem',sourcePartId:'stem',name:'Ось',moduleId:'m',materialId:'oak',
    min:[9,9,0],max:[11,11,100],frame:{origin:[10,10,0],rotation:[0,0,0,1]},
    geometry:{kind:'revolution',height:100,topRadius:1,bottomRadius:1}}];
  const r=measure(s);
  expect(r.pairs).toEqual([{axis:'z',partIds:['stem','cap'],areaMm2:expect.closeTo(3.06,1),gapMm:0}]);
  expect(r.coverage).toBe('partial');
});

it('не принимает плоскую хорду аппроксимации за торец цилиндра',()=>{
  const s=scene(part('edge',[0,0,0],[4.5,20,100],'yz'));
  s.solids=[{id:'mesh/stem',sourcePartId:'stem',name:'Ось',moduleId:'m',materialId:'oak',
    min:[4.5,4.5,0],max:[15.5,15.5,100],frame:{origin:[10,10,0],rotation:[0,0,0,1]},
    geometry:{kind:'revolution',height:100,topRadius:5.5,bottomRadius:5.5}}];
  expect(measure(s)).toMatchObject({coverage:'partial',pairs:[],unconnected:[]});
});

it('примыкание выдвижного фасада к корпусу не маскирует отдельную группу полок',()=>{
  const s=scene(part('wall',[0,0,0],[18,600,300],'yz'),part('shelf',[18,0,0],[200,18,300]),
    part('drawer',[0,0,-18],[200,600,0],'xy'),part('air1',[30,120,40],[100,138,260]),
    part('air2',[30,138,40],[100,156,260]));
  s.motions=[{id:'one',label:'Выдвижение',kind:'drawer',base:0,
    tracks:[{type:'slide',partIds:['mesh/drawer'],offset:[0,0,-220]}]}];
  expect(measure(s).islands).toEqual([['air1','air2']]);
});

it('площадь опоры на торце гнутой стенки соответствует четверти кольца с допуском триангуляции',()=>{
  const bend=part('arc',[0,0,0],[100,180,100],'xy');
  bend.bend={center:[0,0],outerRadius:100,thickness:16,startDegrees:0,arcDegrees:90};
  const lid=part('top',[0,180,0],[100,198,100]);
  const r=measure(scene(bend,lid));
  expect(r.pairs).toHaveLength(1);
  expect(r.pairs[0]).toMatchObject({partIds:['arc','top'],axis:'y',gapMm:0});
  expect(Math.abs(r.pairs[0].areaMm2-Math.PI/4*(100**2-84**2))).toBeLessThan(5);
});
