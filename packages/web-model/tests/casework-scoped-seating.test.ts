import { expect, it } from 'vitest';
import { intersectsPanelStock, intersectsRoundInsertStock, seatScopedCasework } from '../src/casework-scoped-seating.js';
import { rectangle } from '../src/contours.js';
import { makeGlb } from '../src/glb.js';
import { compileScene } from '../src/scene.js';
import { freePanelSchema, freeSolidSchema, webSpecSchema } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

function fixture() {
  const panel=(part:Record<string,unknown>)=>freePanelSchema.parse({materialId:'board-oak',groupId:'inside',...part});
  const oldSpec=webSpecSchema.parse({version:1,name:'Сохранённая прихожая',
    modules:[{id:'case',name:'Корпус',width:800,height:900,depth:420,frontClearance:16}],
    groups:[{id:'inside',name:'Крепление',moduleId:'case'}],
    panels:[
      panel({id:'original-door',name:'Прежняя створка',role:'front',plane:'xy',x:2,y:2,uSize:385,vSize:896,thickness:16}),
      panel({id:'jamb',name:'Вертикальная перегородка',role:'partition',plane:'yz',x:390,y:16,z:16,uSize:868,vSize:401,thickness:16}),
      panel({id:'lining',name:'Задник ниши',role:'fixed-fascia',plane:'xy',x:406,y:16,z:401,uSize:378,vSize:868,thickness:16,outline:'custom',
        contours:[rectangle(378,868),[{type:'circle',center:[300,230],radius:18}]]}),
      panel({id:'return',name:'Сохранённый откос',role:'fixed-fascia',plane:'yz',x:770,y:16,z:350,uSize:484,vSize:51,thickness:10}),
    ]});
  const spec=structuredClone(oldSpec), body=spec.modules[0];
  spec.panels.push(panel({id:'new-door',name:'Верхняя дверь',role:'front',materialId:'front-enamel-ivory',
    plane:'xy',x:402,y:502,z:2,uSize:396,vSize:396,thickness:18}));
  spec.panels.push(panel({id:'support',name:'Опора верхнего отсека',role:'partition',plane:'xz',
    x:406,y:496,z:18,uSize:378,vSize:399,thickness:16}));
  spec.solids=[freeSolidSchema.parse({id:'glass',name:'Прозрачная накладка',role:'light-cover',materialId:'front-glass-clear-6',
    groupId:'inside',x:706,y:246,z:401,geometry:{kind:'extrusion',height:6,contours:[[{type:'circle',center:[0,0],radius:18}]]}})];
  spec.motions=[{id:'lid-hinge',label:'Верхняя дверь',kind:'door',base:0,
    tracks:[{type:'hinge',partIds:['new-door/panel'],axis:[0,1,0],pivot:[402,502,2],angleDegrees:90}]}];
  return {spec,body,saved:compileScene(oldSpec),removed:new Set<string>(),added:new Set(['new-door/panel','support/panel','glass/solid']),
    wholeMotions:new Set(['lid-hinge'])};
}

it('посаживает новую дверь и опору на прежние плоскости, не сдвигая корпус и круглую накладку',()=>{
  const input=fixture(),draft=compileScene(input.spec);
  const seam=(scene:typeof draft)=>scene.panels.find(p=>p.id==='jamb/panel')!;
  const door=(scene:typeof draft)=>scene.panels.find(p=>p.id==='new-door/panel')!;
  const rear=(scene:typeof draft)=>scene.panels.find(p=>p.id==='lining/panel')!;
  const shelf=(scene:typeof draft)=>scene.panels.find(p=>p.id==='support/panel')!;
  expect(intersectsPanelStock(door(draft),seam(draft))).toBe(true);
  expect(intersectsPanelStock(shelf(draft),rear(draft))).toBe(true);
  const after=seatScopedCasework(input);
  expect(door(after).min[2]).toBe(0);
  expect(door(after).max[2]).toBe(16);
  expect(door(after).materialId).toBe('board-oak');
  expect(after.motions?.find(m=>m.id==='lid-hinge')?.tracks[0]).toMatchObject({pivot:[402,502,0]});
  expect(shelf(after).min[1]).toBe(500);
  expect(shelf(after).max[2]).toBe(401);
  for(const part of input.saved.panels)expect(after.panels.find(p=>p.id===part.id)).toEqual(part);
  const glass=after.solids!.find(p=>p.id==='glass/solid')!;
  expect(intersectsPanelStock(glass,rear(after))).toBe(true);
  expect(intersectsRoundInsertStock(glass,rear(after))).toBe(false);
  expect(makeGlb(after).toString('ascii',0,4)).toBe('glTF');
  if(hasB3dExporter){
    const native=exportB3dForTest(after),front=native.find(p=>child(p,'Name')?.value==='Верхняя дверь'&&child(p,'Type')?.value===4002)!;
    expect(child(front,'Thick').value).toBe(16);
    expect(child(front,'Mat').value).toBe('ЛДСП Дуб натуральный 16 мм');
  }
});

it('отклоняет цилиндр, который действительно пересекает материал за пределом сверления',()=>{
  const input=fixture();
  input.spec.solids![0].x+=2;
  expect(()=>seatScopedCasework(input)).toThrow(/за пределами кругового выреза/u);
});
