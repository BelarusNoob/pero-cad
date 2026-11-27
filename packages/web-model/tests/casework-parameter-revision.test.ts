import { expect, it, vi } from 'vitest';
import { editCaseworkConstruction } from '../src/casework-construction-edit.js';
import { mergeCaseworkParameterRevision } from '../src/casework-parameter-revision.js';
import { rectangle } from '../src/contours.js';
import { compileFastCasework, type CaseworkInput } from '../src/fast-casework.js';
import { compileScene } from '../src/scene.js';
import { freePanelSchema } from '../src/spec.js';

function dresser():CaseworkInput {
  return {brief:'Комод. Габариты изделия 700 × 890 × 450 мм. Фасады — шпон дуба.',
    requestText:'Габариты изделия 700 × 890 × 450 мм.',layout:{visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],
      blocks:[{id:'case',name:'Комод',kind:'cabinet',bbox:[90,80,910,920],
        frontCorners:{kind:'front-to-side',round:true,radiusMm:24,evidence:'brief'},
        faces:[{kind:'drawer',bbox:[147,110,853,888],count:3,repeat:'y',pull:{kind:'edge'}}]}]}};
}
const custom=()=>freePanelSchema.parse({id:'operator-part',name:'Деталь пользователя',role:'loose',plane:'xy',
  x:925,y:70,z:40,uSize:35,vSize:70,thickness:6,materialId:'front-glass-clear-6'});

it('переносит только новый радиус и сохраняет отделку, пользовательский объект и его правку',async()=>{
  const source=dresser(), saved=compileFastCasework(source).spec, read=vi.fn();
  const facade=saved.panels.find(p=>p.role==='drawer-front')!;
  facade.materialId='board-graphite';
  saved.panels.push(custom());
  saved.objectEdits=[{action:'setAppearance',target:{kind:'part',id:'operator-part/panel'},color:'#557788'}];
  const before=compileScene(saved), snapshot=structuredClone(saved);
  const result=await editCaseworkConstruction({text:'Измени радиус перехода до 30 мм, остальные размеры и детали сохрани.',current:saved,caseworkSource:source,
    images:[],history:[]},read);
  if(result?.kind!=='propose')throw Error(result?.text);
  const after=compileScene(result.spec);
  expect(after.panels.find(p=>p.id==='operator-part/panel')).toEqual(before.panels.find(p=>p.id==='operator-part/panel'));
  expect(after.panels.find(p=>p.id===facade.id+'/panel')?.materialId).toBe('board-graphite');
  expect(result.spec.modules[0].frontCorners?.radiusMm).toBe(30);
  expect(result.spec.objectEdits).toEqual(snapshot.objectEdits);
  expect(result.text).toBe('Радиус перехода корпуса 30 мм.');
  expect(saved).toEqual(snapshot);
  expect(read).not.toHaveBeenCalled();
});

it('передаёт общий запрос с переносом полки целиком при заданном радиусе', async () => {
  const source=dresser(), saved=compileFastCasework(source).spec, read=vi.fn(), before=structuredClone(saved);
  const result=await editCaseworkConstruction({text:'Измени радиус перехода до 30 мм и перемести полку вверх на 20 мм.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  expect(result).toBeUndefined();
  expect(saved).toEqual(before);
  expect(read).not.toHaveBeenCalled();
});

it('новый захват сохраняет другую фрезеровку и дополнительные детали на прежней траектории',async()=>{
  const source=dresser(), saved=compileFastCasework(source).spec, read=vi.fn();
  const facade=saved.panels.find(p=>p.role==='drawer-front')!;
  facade.milling=[{id:'author-cut',name:'Гравировка',face:'min',path:[{type:'line',start:[34,19],end:[68,19]}],
    profile:[[-2,0],[2,0],[1.5,1],[-1.5,1]]}];
  saved.panels.push({...custom(),groupId:facade.groupId});
  const oldMotion=saved.motions!.find(m=>m.id===facade.groupId)!;
  oldMotion.tracks[0].partIds.push('operator-part/panel');
  const result=await editCaseworkConstruction({text:'У всех ящиков ручки сделаны выборкой материала по верхней кромке.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  if(result?.kind!=='propose')throw Error(result?.text);
  const scene=compileScene(result.spec), panel=scene.panels.find(p=>p.id===facade.id+'/panel')!;
  expect(panel.milling?.map(cut=>cut.id).sort()).toEqual(['author-cut','finger-pull']);
  expect(scene.motions?.find(m=>m.id===oldMotion.id)?.tracks[0].partIds).toContain('operator-part/panel');
  expect(result.text).toBe('Изменены фрезерованные захваты на 3 фасадах.');
  expect(read).not.toHaveBeenCalled();
});

it('запрашивает уточнение, когда удаление ручки оставило бы подвешенную правку без цели',async()=>{
  const source=dresser(),saved=compileFastCasework(source).spec,read=vi.fn();
  const handle=saved.solids!.find(p=>p.role==='handle')!;
  saved.objectEdits=[{action:'setAppearance',target:{kind:'part',id:handle.id+'/solid'},color:'#445566'}];
  const before=structuredClone(saved);
  const result=await editCaseworkConstruction({text:'Убери наружные ручки на ящиках.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  expect(result?.kind).toBe('clarify');
  expect(result?.text).toMatch(/привязк|сохранённ/u);
  expect(saved).toEqual(before);
  expect(read).not.toHaveBeenCalled();
});

it('останавливается, если сохранённая фрезеровка закрывает одну из запрошенных выборок',async()=>{
  const source=dresser(),saved=compileFastCasework(source).spec,read=vi.fn();
  const facade=saved.panels.find(p=>p.role==='drawer-front')!;
  saved.objectEdits=[{action:'replaceMilling',target:{kind:'part',id:facade.id+'/panel'},operations:[]}];
  const result=await editCaseworkConstruction({text:'У всех ящиков ручки сделаны выборкой материала по верхней кромке.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  expect(result?.kind).toBe('clarify');
  expect(result?.text).toMatch(/препятствует изменению захвата на фасаде/u);
  expect(read).not.toHaveBeenCalled();
});

it('перемещает с подвесным корпусом явно прикреплённую деталь и сохраняет отдельную',async()=>{
  const source=dresser();
  source.brief+=' Корпус подвесной. Низ корпуса от пола 100 мм.';
  source.layout.blocks[0].mounting={support:'wall',floorElevationMm:100,evidence:'brief'};
  const saved=compileFastCasework(source).spec, read=vi.fn();
  const group=saved.groups!.find(g=>g.moduleId==='case')!;
  saved.panels.push(custom(),{...custom(),id:'operator-attached',groupId:group.id,y:185});
  const before=compileScene(saved);
  const result=await editCaseworkConstruction({text:'Увеличь просвет под корпусом до 135 мм.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  if(result?.kind!=='propose')throw Error(result?.text);
  const scene=compileScene(result.spec);
  expect(scene.panels.find(p=>p.id==='operator-part/panel')).toEqual(before.panels.find(p=>p.id==='operator-part/panel'));
  expect(scene.panels.find(p=>p.id==='operator-attached/panel')?.min[1]).toBeCloseTo(220,3);
  expect(result.text).toBe('Низ корпуса на высоте 135 мм от пола.');
  expect(read).not.toHaveBeenCalled();
});

it('сохраняет согласованную глубину корпуса при снятии выступающих ручек',async()=>{
  const source=dresser(),read=vi.fn();
  source.requestText='Габариты корпуса 700 × 890 × 450 мм.';
  const saved=compileFastCasework(source).spec;
  const result=await editCaseworkConstruction({text:'Убери наружные ручки на ящиках.',
    current:saved,caseworkSource:source,images:[],history:[]},read);
  if(result?.kind!=='propose')throw Error(result?.text);
  expect(result.spec.modules[0].depth).toBe(saved.modules[0].depth);
  expect(compileScene(result.spec).solids?.some(p=>p.role==='handle')??false).toBe(false);
  expect(result.text).toMatch(/Снято наружных ручек.*Полная глубина 450 мм/u);
  expect(read).not.toHaveBeenCalled();
});

it('просит заново указать индекс кромки после изменения порядка участков контура',()=>{
  const source=dresser(), base=compileFastCasework(source).spec, saved=structuredClone(base), candidate=structuredClone(base);
  const changed=candidate.panels.find(p=>p.role==='drawer-front')!;
  const shape=rectangle(changed.uSize,changed.vSize);
  changed.outline='custom';
  changed.contours=[[...shape.slice(1),shape[0]]];
  saved.objectEdits=[{action:'setEdge',target:{kind:'part',id:changed.id+'/panel'},
    selector:{kind:'segment',segmentIndex:0},edge:{materialId:'edge-white',thickness:1}}];
  expect(()=>mergeCaseworkParameterRevision({saved,base,baseline:compileScene(base),before:compileScene(saved),candidate,
    scope:{bodyId:'case',corners:true,dimensions:{},hooks:false,mounting:false,pocket:false,pulls:false}}))
    .toThrow(/сохранённ.*индекс.*кромк/u);
});

it('для нескольких пунктов даёт общий краткий отчёт по реально изменившимся запросам',async()=>{
  const source=dresser(),current=compileFastCasework(source).spec,read=vi.fn();
  const result=await editCaseworkConstruction({text:'Переход от фасада к боковинам радиусный с обоих боков, радиус 30 мм. '+
    'У всех ящиков ручки сделаны выборкой материала по верхней кромке.',current,caseworkSource:source,images:[],history:[]},read);
  if(result?.kind!=='propose')throw Error(result?.text);
  expect(result.text).toBe('Выполнено 2 изменения.\n1. Радиус перехода корпуса 30 мм.\n2. Изменены фрезерованные захваты на 3 фасадах.');
  expect(read).not.toHaveBeenCalled();
});
