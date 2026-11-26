import { describe, expect, it } from 'vitest';
import { mergeCaseworkEdit, summarizeCaseworkEdit } from '../src/casework-edit-scope.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { CaseworkEditTargets } from '../src/casework-topology-edit.js';

const blank:CaseworkEditTargets={fronts:[],fixtures:[],pulls:[],shoe:[]};
const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],
  blocks:[{id:'hall',kind:'cabinet',bbox:[0,0,1000,1000],faces:[{bbox:[0,0,500,1000],kind:'door'},{bbox:[500,0,1000,500],kind:'open'}]}],accessories:[]};
const groups=[{id:'left-door',name:'Левая дверь',moduleId:'hall'},{id:'internals',name:'Наполнение',moduleId:'hall'}];
const module={id:'hall',name:'Шкаф',width:1000,height:2000,depth:500,frontClearance:16};
const face={id:'existing',name:'Левый фасад',role:'front',groupId:'left-door',x:2,y:2,z:0,plane:'xy',uSize:494,vSize:1996,
  thickness:16,materialId:'board-oak',holes:[{face:'min',diameter:3,depth:6,center:[65,70]}]};
const hinge={id:'left-door',label:'Левая дверь',kind:'door',tracks:[{type:'hinge',pivot:[2,2,0],axis:[0,1,0],angleDegrees:90,partIds:['existing/panel']}]};
const original=webSpecSchema.parse({version:1,name:'Шкаф',modules:[module],groups,panels:[face,
  {id:'custom-shelf',name:'Полка сотрудника',plane:'xz',x:32,y:200,z:80,uSize:400,vSize:300,thickness:16,materialId:'board-oak',groupId:'internals',role:'shelf'},
  {id:'shelf-in-bay',name:'Полка внутри закрываемого отсека',plane:'xz',x:510,y:1460,z:40,uSize:450,vSize:400,thickness:16,materialId:'board-oak',groupId:'internals',role:'shelf'}],
  objectEdits:[{action:'setAppearance',target:{kind:'part',id:'existing/panel'},color:'#668899'}],motions:[hinge]});
const proposed=webSpecSchema.parse({version:1,name:'Переименованный шкаф',modules:[{...module,depth:530,boardMaterial:'board-white'}],
  groups:[...groups,{id:'upper-door',name:'Верхняя дверь',moduleId:'hall'}],
  panels:[{...face,materialId:'board-white',holes:[],vSize:900},
    {...face,id:'upper-face',name:'Верхний фасад',groupId:'upper-door',x:502,y:1002,vSize:996,holes:[]},
    {id:'floor',name:'Дно верхнего отсека',groupId:'internals',role:'partition',plane:'xz',x:500,y:992,z:16,uSize:484,vSize:480,thickness:16,materialId:'board-white'}],
  motions:[hinge,{id:'upper-door',label:'Верхняя дверь',kind:'door',tracks:[{type:'hinge',pivot:[996,1002,0],axis:[0,1,0],angleDegrees:-90,partIds:['upper-face/panel']}]}]});

describe('isolated casework corrections',()=>{
  it('keeps an older cabinet, its custom finish, drilling, extra shelf and hinge when a compartment gains a door',()=>{
    const targets:CaseworkEditTargets={...blank,fronts:[{from:'open',to:'door',count:1,boxes:[[500,0,1000,500]],afterBoxes:[[500,0,1000,500]]}]};
    const next=mergeCaseworkEdit({beforeSpec:original,candidateSpec:proposed,beforeLayout:layout,afterLayout:layout,targets});
    const before=compileScene(original),after=compileScene(next);
    for(const part of before.panels)expect(after.panels.find(p=>p.id===part.id)).toEqual(part);
    expect(next.modules).toEqual(original.modules);
    expect(next.objectEdits?.filter(op=>op.target.id!=='upper-face/panel')).toEqual(original.objectEdits);
    expect(after.panels.find(p=>p.id==='upper-face/panel')?.materialId).toBe(before.panels.find(p=>p.id==='existing/panel')!.materialId);
    expect(after.motions?.find(m=>m.id==='left-door')).toEqual(before.motions?.[0]);
    expect(after.motions?.filter(m=>m.kind==='door')).toHaveLength(2);
    expect(after.panels.find(p=>p.id==='floor/panel')).toBeDefined();
    expect(summarizeCaseworkEdit(before,after,targets,'Сверху справа вместо открытого отсека поставь дверцу.')).toMatch(/^Выполнено 1 изменение\.\n1\./u);
    expect(original.panels).toHaveLength(3);
  });
});
