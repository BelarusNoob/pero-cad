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

  it('объединяет четыре полотна, сохраняя внутреннюю перегородку, и запрашивает подтверждение для обработанного полотна',()=>{
    const leaf=(lane:number,tier:number,height:number)=>{
      const id=`leaf-${lane}-${tier}`,x=2+500*lane,y=2+1000*tier;
      const panel={...face,id:id+'-face',holes:[],groupId:id,x,y,uSize:496,vSize:height};
      const motion={...hinge,id,tracks:[{...hinge.tracks[0],pivot:[x,y,0],partIds:[panel.id+'/panel']}]};
      return {panel,motion,group:{id,name:id,moduleId:'hall'}};
    };
    const archived=[leaf(0,0,996),leaf(0,1,996),leaf(1,0,996),leaf(1,1,996)];
    const joined=[leaf(0,0,1996),leaf(1,0,1996)];
    const partition={...original.panels[1],id:'partition',role:'partition',y:1000,z:16};
    const spec=(leaves:typeof archived,interior:boolean)=>webSpecSchema.parse({...original,objectEdits:[],
      panels:[...leaves.map(leaf=>leaf.panel),...(interior?[partition]:[])],
      motions:leaves.map(leaf=>leaf.motion),groups:[groups[1],...leaves.map(leaf=>leaf.group)]});
    const beforeSpec=spec(archived,true),candidateSpec=spec(joined,false);
    const targets:CaseworkEditTargets={...blank,fronts:[{from:'door',to:'door',continuousPair:true,withHandles:true,count:2,
      beforeCount:4,afterCount:2,boxes:[[0,0,500,500],[0,500,500,1000],[500,0,1000,500],[500,500,1000,1000]],
      afterBoxes:[[0,0,500,1000],[500,0,1000,1000]]}]};
    const input={beforeSpec,candidateSpec,beforeLayout:layout,afterLayout:layout,targets};
    const after=mergeCaseworkEdit(input);
    expect(after.motions).toHaveLength(2);
    expect(after.panels.find(panel=>panel.id===partition.id)).toEqual(beforeSpec.panels.find(panel=>panel.id===partition.id));
    const userStock=structuredClone(beforeSpec);
    userStock.panels[1].holes=[{face:'min',diameter:3,depth:6,center:[65,70]}];
    expect(()=>mergeCaseworkEdit({...input,beforeSpec:userStock})).toThrow('отдельная обработка');
  });

  it('связывает обувную полку по её отметке и сохраняет перегородку на границе её отсека',()=>{
    const horizontal={...original.panels[1],x:510,z:26,uSize:455,vSize:430,thickness:16};
    const shoe={...horizontal,id:'shoe-board',name:'Обувная полка',y:148};
    const divider={...horizontal,id:'bank-floor',name:'Межсекционная перегородка',role:'partition' as const,y:398};
    const other={...horizontal,id:'other-shelf',name:'Соседняя полка',y:292};
    const beforeSpec=webSpecSchema.parse({...original,panels:[...original.panels,shoe,divider,other]});
    const candidateSpec=webSpecSchema.parse({...original,panels:[...original.panels,{...shoe,y:170},divider,{...other,y:302}]});
    const beforeLayout:FastPerception={...layout,accessories:[{id:'shoe-lip',kind:'shelf',use:'shoe',parentId:'hall',bbox:[515,920,960,924]}]};
    const afterLayout:FastPerception={...layout,accessories:[{...beforeLayout.accessories[0],bbox:[515,909,960,913]}]};
    const targets:CaseworkEditTargets={...blank,shoe:[{id:'shoe-lip',bbox:[500,800,1000,1000]}]};
    const next=mergeCaseworkEdit({beforeSpec,candidateSpec,beforeLayout,afterLayout,targets});
    const before=compileScene(beforeSpec), after=compileScene(next);
    expect(after.panels.find(panel=>panel.id==='shoe-board/panel')?.min[1]).toBe(170);
    expect(after.panels.filter(panel=>panel.id!=='shoe-board/panel')).toEqual(before.panels.filter(panel=>panel.id!=='shoe-board/panel'));
    expect(after.motions).toEqual(before.motions);
  });
});
