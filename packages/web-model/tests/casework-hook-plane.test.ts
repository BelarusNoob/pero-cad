import { expect, it, vi } from 'vitest';
import { editCaseworkConstruction } from '../src/casework-construction-edit.js';
import { checkHookPlane } from '../src/casework-hook-plane.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { localRevisionEdit, planLocalRevisionEdit } from '../src/local-revision-edit.js';
import { compileScene } from '../src/scene.js';

function cabinet() {
  const bodyId='closet';
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{
    id:bodyId,kind:'cabinet',bbox:[100,70,900,900],dimensions:{widthMm:1390,heightMm:2180,depthMm:560},
    faces:[{kind:'door',bbox:[100,70,589,900],repeat:'x',count:2},{kind:'open',bbox:[590,70,900,900]}],
  }],accessories:[{id:'hook-row',kind:'hooks',parentId:bodyId,count:3,bbox:[640,270,853,297]},
    {id:'saved-light',kind:'light',parentId:bodyId,bbox:[630,548,860,557]}]};
  const base={layout,brief:'Шкаф с открытым отсеком, подсветка 3000 К.'};
  const current=compileFastCasework(base).spec, before=compileScene(current);
  const observed=structuredClone(layout);
  observed.blocks[0].pockets=[{id:'alcove',shape:'inset',evidence:'brief',opening:[591,518,899,662],setbackMm:84}];
  observed.accessories=[{id:'reread-light',kind:'light',parentId:bodyId,bbox:[620,507,871,515],pocketId:'alcove'}];
  const read=vi.fn().mockResolvedValue(observed);
  const input={current,previousScene:before,caseworkSource:base,history:[],
    images:[{source:'project' as const,mimeType:'image/png',data:''}],
    text:'Исправь по фото. Сделай карман в двойной стенке с дном и задней стенкой. Сохрани крючки и подсветку.'};
  return {bodyId,current,before,input,read};
}

it('сохраняет проверенную правку на той же редакции до отдельного согласия на перемещение крючков',async()=>{
  const {bodyId,current,before,input,read}=cabinet();
  const question=await editCaseworkConstruction(input,read);
  if(question?.kind!=='clarify'||!question.pendingEdit?.caseworkHookPlane)throw Error(question?.text);
  expect(question.text).toMatch(/3 шт\.\).*84 мм к фасадам.*Перенести их вместе с облицовкой или оставить текущую редакцию/u);
  expect(compileScene(current)).toEqual(before);
  const pendingEdit=JSON.parse(JSON.stringify(question.pendingEdit)) as typeof question.pendingEdit;
  const approve='Перенеси крючки вместе с облицовкой.', followup={...input,images:[],pendingEdit};
  expect(localRevisionEdit(approve,current,pendingEdit,true)).toBe('exact');
  expect(localRevisionEdit(approve+' И перекрась дверцы.',current,pendingEdit,true)).toBeUndefined();
  for(const text of ['Оставить текущую редакцию','Не двигать'])
    expect(await planLocalRevisionEdit({...followup,text})).toMatchObject({kind:'answer',text:'Текущая редакция сохранена.'});

  const accepted=await planLocalRevisionEdit({...followup,text:approve});
  if(accepted?.kind!=='propose')throw Error(accepted?.text);
  expect(accepted).toMatchObject({preservedEnvelope:true,execution:'local-parameters',text:expect.stringContaining('84 мм к фасадам')});
  const after=compileScene(accepted.spec);
  expect(checkHookPlane(before,after,bodyId)).toEqual({kind:'depth',count:3,deltaZ:-84,direction:'к фасадам'});
  expect(after.solids?.filter(part=>part.role==='lighting').map(part=>part.id)).toEqual(['saved-light/solid']);
  expect(after.panels.filter(panel=>panel.name==='Передняя стенка кармана').length).toBeGreaterThan(1);
  expect(after.bounds).toEqual(before.bounds);
  expect(after.motions).toEqual(before.motions);
  expect(checkHookPlane(after,after,bodyId)).toEqual({kind:'same'});
  const repeated=await editCaseworkConstruction({...input,current:accepted.spec,previousScene:after,caseworkSource:accepted.caseworkSource,images:[]},read);
  expect(repeated).toMatchObject({kind:'answer'});
  expect(repeated).not.toHaveProperty('pendingEdit');
  expect(await planLocalRevisionEdit({...followup,current:accepted.spec,previousScene:after,text:approve})).toMatchObject({kind:'answer'});
  expect(await planLocalRevisionEdit({...followup,pendingEdit:undefined,text:approve})).toMatchObject({kind:'answer'});
  const changedPlan=structuredClone(pendingEdit);
  changedPlan.caseworkHookPlane!.plan.spec.name='Подменённая редакция';
  expect(await planLocalRevisionEdit({...followup,pendingEdit:changedPlan,text:approve})).toMatchObject({kind:'answer'});
  expect(read).toHaveBeenCalledTimes(1);
  expect(compileScene(current)).toEqual(before);
});

it('отклоняет перенос по X/Y, другой тип крючка, другой материал, владельца и изменённый корпус',async()=>{
  const {bodyId,before,input,read}=cabinet();
  const prompt=await editCaseworkConstruction(input,read);
  if(prompt?.kind!=='clarify'||!prompt.pendingEdit?.caseworkHookPlane)throw Error(prompt?.text);
  const after=compileScene(prompt.pendingEdit.caseworkHookPlane.plan.spec);
  for(const change of ['x','y','shape','material','owner','shell','support-gap'] as const){
    const frame=structuredClone(after), hook=frame.solids!.find(part=>part.role==='hardware'&&part.name.startsWith('Крючок '))!;
    if(change==='x'||change==='y')for(const position of [hook.min,hook.max,hook.frame.origin])position[change==='x'?0:1]+=1;
    if(change==='shape'&&hook.geometry.kind==='extrusion')hook.geometry.height+=1;
    if(change==='material')hook.materialId='metal-zinc';
    if(change==='owner')hook.groupId='another-lining';
    if(change==='shell')frame.panels.find(part=>part.role==='side-l')!.max[2]-=1;
    if(change==='support-gap')frame.panels.find(part=>part.groupId===hook.groupId&&part.min[2]===hook.max[2]&&
      part.min[1]<=hook.min[1]&&part.max[1]>=hook.max[1])!.min[2]+=1;
    expect(checkHookPlane(before,frame,bodyId),change).toEqual({kind:'uncertain'});
  }
  const explicit=await editCaseworkConstruction({...input,text:input.text+' Крючки не двигать.'},read);
  expect(explicit).toMatchObject({kind:'answer',text:expect.stringContaining('Текущая редакция сохранена')});
  expect(explicit).not.toHaveProperty('pendingEdit');
});
