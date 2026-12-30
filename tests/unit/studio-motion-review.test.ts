import {expect,it} from 'vitest';
import {rectangle,transformPath} from '../../packages/web-model/src/contours.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import type {Motion,Scene,ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';
import {reviewMotion} from '../../studio/kernel/motion-review.js';

function plate(id:string,min:Vec3,max:Vec3):ScenePanel {
  return {id,name:'Деталь',sourcePartId:'source:'+id,min,max,moduleId:'m',materialId:'oak',
    role:'loose',plane:'xy',holes:[],edges:[]};
}
function scene(panels:ScenePanel[],motions:Motion[]):Scene {
  return {name:'Изделие',units:'mm',modules:[{id:'m',name:'Узел'}],panels,motions,
    materials:[{id:'oak',kind:'board',name:'Дуб',unit:'м²',thickness:18,color:'#345678'}],
    bounds:{min:[-1200,-1200,-1200],max:[1200,1200,1200]}};
}
function slide(id:string,offset:Vec3):Motion {
  return {id:'move:'+id,label:'Выдвижение',kind:'drawer',base:0,tracks:[{type:'slide',partIds:[id],offset}]};
}
const run=(s:Scene)=>reviewMotion(s,makeGlb(s));

it('находит тонкое препятствие между крайними позами и указывает детали из программы',()=>{
  const s=scene([plate('leaf',[0,0,0],[100,100,1]),plate('bridge',[0,0,212],[100,100,213])],
    [slide('leaf',[0,0,1000])]);
  const r=run(s);
  expect(r.findings).toEqual([{motionId:'move:leaf',partIds:['source:leaf','source:bridge'],
    fraction:expect.closeTo(.212,6),volumeMm3:expect.closeTo(10000,0)}]);
  expect(r.motions[0]).toMatchObject({id:'move:leaf',label:'Выдвижение',kind:'drawer'});
  expect(r.examined).toBeGreaterThan(0);
});

it('вращает створку через узкое препятствие только в середине хода, не считает ручку препятствием',()=>{
  const move:Motion={id:'import-motion-g',label:'Открывание',kind:'door',base:0,
    tracks:[{type:'hinge',partIds:['door','knob'],axis:[0,1,0],pivot:[0,0,0],angleDegrees:90}]};
  const s=scene([plate('door',[0,0,-6],[300,100,6]),plate('knob',[240,30,-25],[260,45,-6]),
    plate('post',[145,12,-155],[155,80,-145])],[move]);
  s.groups=[{id:'g',name:'Дверца',moduleId:'m',properties:{PERO_ORIGIN_GROUP_ID:'group-door'}}];
  const r=run(s);
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toMatchObject({motionId:'group-door',partIds:['source:door','source:post']});
  expect(r.findings[0].fraction).toBeCloseTo(.5,1);
  expect(r.findings[0].volumeMm3).toBeGreaterThan(0);
  expect(r.notes.join(' ')).toMatch(/отдельных положениях/);
});

it('выдвигает ящик после открытия связанных механизмов и закрывает независимые от их сохранённой позы',()=>{
  const move=slide('tray',[0,0,100]);
  const support=slide('support',[100,0,0]);
  const cover=slide('cover',[100,0,0]);
  const extra=slide('other',[100,0,0]);
  extra.base=1;
  move.requiresOpen=[cover.id];
  cover.requiresOpen=[support.id];
  const s=scene([
    plate('tray',[0,0,0],[20,20,5]),plate('support',[0,0,20],[20,20,25]),
    plate('cover',[0,0,40],[20,20,45]),plate('other',[100,0,60],[120,20,65]),
  ],[move,support,cover,extra]);
  expect(run(s).findings.map(f=>f.partIds)).toEqual([['source:tray','source:other']]);
});

it('не выдаёт выход из имеющегося наложения за новую коллизию и учитывает относительное движение разных ступеней',()=>{
  const move=slide('tray',[0,0,100]);
  move.tracks.push({type:'slide',partIds:['rail'],offset:[0,0,50]});
  const s=scene([
    plate('tray',[0,0,0],[20,20,5]),plate('embedded',[0,0,2],[20,20,3]),
    plate('rail',[0,0,40],[20,20,45]),
  ],[move]);
  const result=run(s);
  expect(result.findings).toHaveLength(1);
  expect(result.findings[0].partIds.sort()).toEqual(['source:rail','source:tray']);
  expect(result.findings[0].fraction).toBeCloseTo(.8,5);
});

it('не превращает наложение габаритов над сквозным вырезом в дефект',()=>{
  const frame=plate('frame',[0,0,60],[100,100,78]);
  frame.contours=[rectangle(100,100),transformPath(rectangle(30,30),([x,y])=>[x+20,y+20])];
  const r=run(scene([plate('pin',[28,28,0],[38,38,5]),frame],[slide('pin',[0,0,150])]));
  expect(r.findings).toEqual([]);
  expect(r.examined).toBe(1);
  expect(r.motions[0].tested).toBeGreaterThan(1);
});

it('не выдаёт неоднозначную атрибуцию, цикл зависимостей или испорченные данные за проверенную траекторию',()=>{
  const move=slide('tray',[0,0,100]);
  const s=scene([plate('tray',[0,0,0],[20,20,5]),plate('bridge',[0,0,40],[20,20,45])],[move]);
  const glb=makeGlb(s);
  expect(reviewMotion(s,Buffer.alloc(10)).coverage).toBe('unavailable');
  move.requiresOpen=[move.id];
  expect(reviewMotion(s,glb)).toMatchObject({coverage:'unavailable',findings:[]});
  move.requiresOpen=['missing'];
  expect(reviewMotion(s,glb)).toMatchObject({coverage:'unavailable',findings:[]});
  move.requiresOpen=[];
  s.panels[1].sourcePartId=s.panels[0].sourcePartId;
  expect(reviewMotion(s,glb)).toMatchObject({coverage:'unavailable',findings:[]});
});

it('показывает неполный результат при предупреждениях импорта и достижении предела проверки',()=>{
  const move=slide('tray',[0,0,100]);
  const s=scene([plate('tray',[0,0,0],[20,20,5]),plate('bridge',[0,0,40],[20,20,45])],[move]);
  s.importWarnings=[{partId:'bridge',code:'UNSUPPORTED_B3D_MACHINING',count:1}];
  expect(run(s)).toMatchObject({coverage:'partial',findings:[]});
  const dense=scene([s.panels[0],...Array.from({length:600},(_,i)=>plate('post'+i,[0,0,40],[20,20,45]))],[move]);
  const r=run(dense);
  expect(r.coverage).toBe('partial');
  expect(r.notes.join(' ')).toMatch(/предел/);
  expect(r.findings.length).toBeGreaterThan(0);
  expect(r.examined).toBeLessThan(600);
});

it('фиксирует повторное столкновение после полного выхода из статического наложения',()=>{
  const frame=plate('frame',[0,0,0],[100,100,18]);
  frame.contours=[rectangle(100,100),transformPath(rectangle(50,60),([x,y])=>[x+20,y+20])];
  const r=run(scene([frame,plate('pin',[10,35,3],[15,45,13])],[slide('pin',[100,0,0])]));
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0].fraction).toBeGreaterThan(.55);
  expect(r.findings[0].fraction).toBeLessThan(.9);
  expect(r.findings[0].partIds).toEqual(['source:pin','source:frame']);
});
