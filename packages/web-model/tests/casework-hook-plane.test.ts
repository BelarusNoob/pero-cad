import { expect, it, vi } from 'vitest';
import { editCaseworkConstruction } from '../src/casework-construction-edit.js';
import { checkHookPlane, hookPoseConstraint } from '../src/casework-hook-plane.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { ScenePanel } from '../src/spec.js';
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

function apertureCabinet(narrow: boolean) {
  const { bodyId, before, input } = cabinet();
  const layout = structuredClone(input.caseworkSource.layout);
  // The hole is below both the group and the full installed footprint of every retained hook.
  layout.blocks[0].pockets = [{ id: 'aperture', shape: 'inset', evidence: 'brief',
    opening: [narrow ? 600 : 630, 518, 862, 662], setbackMm: 84 }];
  const read = vi.fn().mockResolvedValue(layout);
  return { bodyId, before, input, read };
}

it.each([false, true])('ведёт существующие крючки за прежней облицовкой с замкнутым проёмом (сборная: %s)', async narrow => {
  const { bodyId, before, input, read } = apertureCabinet(narrow);
  const result = await editCaseworkConstruction(input, read);
  if (result?.kind !== 'propose') throw Error(result?.text);
  expect(result.text).toMatch(/3 шт\..*84 мм к фасадам/u);
  const after = compileScene(result.spec);
  const lining = after.panels.filter(part => part.name==='Передняя стенка кармана');
  expect(lining).toHaveLength(narrow ? 4 : 1);
  expect(checkHookPlane(before, after, bodyId)).toEqual({kind:'depth', count:3, deltaZ:-84, direction:'к фасадам', continuedLining:true});
  const actualHooks = (scene: typeof before) => scene.solids!.filter(part => /^Крючок/u.test(part.name));
  expect(actualHooks(after).map(part => [part.id, part.groupId, part.min.slice(0,2), part.max.slice(0,2), part.geometry, part.materialId]))
    .toEqual(actualHooks(before).map(part => [part.id, part.groupId, part.min.slice(0,2), part.max.slice(0,2), part.geometry, part.materialId]));
  expect(after.bounds).toEqual(before.bounds);
  const renamed = (scene: typeof before) => ({ ...scene, panels: scene.panels.map(part =>
    part.role==='fixed-fascia' ? { ...part, id:'renamed-'+part.id, groupId:undefined } : part) });
  expect(checkHookPlane(renamed(before), renamed(after), bodyId)).toMatchObject({continuedLining:true});

  const repeat = await editCaseworkConstruction({ ...input, current:result.spec, previousScene:after, caseworkSource:result.caseworkSource,
    images:[] }, read);
  expect(repeat).toMatchObject({kind:'answer', text:expect.stringContaining('уже отражена')});
  expect(read).toHaveBeenCalledOnce();
});

it('не переносит крепления через другое место установки или прорезанный материал', async () => {
  const { bodyId, before, input, read } = apertureCabinet(false);
  const result = await editCaseworkConstruction(input, read);
  if (result?.kind !== 'propose') throw Error(result?.text);
  const after = compileScene(result.spec);
  const panel = after.panels.find(part => part.name==='Передняя стенка кармана')!;
  const lining: ScenePanel = { ...structuredClone(panel), id:'independent-pier', contours:undefined,
    min:[...panel.min], max:[...panel.max] };
  lining.min[2]-=25; lining.max[2]-=25;
  const competition = { ...after, panels:[...after.panels, lining] };
  expect(checkHookPlane(before, competition, bodyId)).toEqual({kind:'depth',count:3,deltaZ:-84,direction:'к фасадам'});
  const hidden = { ...after, solids:after.solids!.map(part => before.solids!.find(old=>old.id===part.id && /^Крючок/u.test(old.name)) ?? part) };
  expect(checkHookPlane(before, hidden, bodyId)).toEqual({kind:'uncertain'});
  const removed = { ...before, panels:before.panels.filter(part => part.name!=='Отделка открытой ниши') };
  expect(checkHookPlane(before, removed, bodyId)).toEqual({kind:'uncertain'});
  const hole = panel.contours![1];
  hole.forEach(edge => { if (edge.type==='line') for (const point of [edge.start,edge.end]) point[1]+=740; });
  expect(checkHookPlane(before, after, bodyId)).toEqual({kind:'uncertain'});

  const hold = 'Сохрани мировые координаты крючков.';
  expect(hookPoseConstraint(hold)).toBe('depth');
  const requested = await editCaseworkConstruction({ ...input, text:input.text+' '+hold }, read);
  expect(requested).toMatchObject({kind:'answer',text:expect.stringContaining('Текущая редакция сохранена')});
  expect(requested).not.toHaveProperty('pendingEdit');
  const front = 'Не двигай крючки по X и Y.';
  expect(hookPoseConstraint(front)).toBe('front-plane');
  expect(await editCaseworkConstruction({ ...input, text:input.text+' '+front }, read)).toMatchObject({kind:'propose'});
});
