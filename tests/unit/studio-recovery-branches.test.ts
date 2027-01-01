import {expect} from 'vitest';
import {ask,create,mounted,send,setupResume,test,userTexts} from './studio-recovery-fixture.js';

const replan={name:'build_model',arguments:{mounting:'replan',params:{rear:6}}};
const runner=mounted[1];
const restore=[
  runner,
  {name:'join_panels',arguments:{mode:'update',placements:[]}},
  {name:'mount_hardware',arguments:{mode:'update',placements:[]}},
];
type Rig=Awaited<ReturnType<typeof setupResume>>;

async function initial({open,last,calculate}:Rig){
  await open().send(send('Ящик с двумя ручками'));
  await open().work();
  expect(last()).toMatchObject({status:'completed',hasAssembly:true});
  const {snapshot,trial}=await open().restore();
  // Новый B3D должен отличаться от исходного, даже если номера плит сохранены.
  const next=structuredClone(snapshot!.result);
  const back=next.scene.panels.find(p=>p.id==='spine')!;
  back.max[2]=back.min[2]+6;
  calculate.mockResolvedValue(next);
  return {baseRevisionId:snapshot!.id,baseJobId:String(last().jobId),sha:trial!.sha256};
}

test('после отказа при перепроектировании возвращает геометрию и план, монтаж завершается отдельно',async()=>{
  const rig=await setupResume([...mounted,'Собрал',replan,'отказ','Показываю форму',...restore,'Собрал заново']);
  const {open,last,contexts,calculate,pause}=rig;
  const old=await initial(rig);
  await open().send(send('Задник 6 мм, крепёж пересмотрим отдельно'));
  await open().work();
  const id=await pause();
  expect(last().ref).toBeUndefined();
  const work=await open().working(id,Number(last().recoverySeq));
  expect(work).toMatchObject({stage:'shape',snapshot:{parentId:old.baseRevisionId}});
  expect(work!.trial).toBeUndefined();
  const revisionId=work!.snapshot.id;
  const sourceSha=work!.snapshot.artifact.hashes.b3d;
  expect((await open().restore()).trial?.sha256).toBe(old.sha);
  await open().send({...send('Покажи только форму'),resumeJobId:id});
  await open().work();
  expect(last()).toMatchObject({status:'completed',revisionId,parentId:old.baseRevisionId,mountPending:true});
  expect(last().hasAssembly).not.toBe(true);
  expect(last().carriedJobId).toBeUndefined();
  expect((await open().restore()).trial).toBeUndefined();
  expect(userTexts(contexts.at(-1)!.messages)).toEqual([
    'Ящик с двумя ручками','Задник 6 мм, крепёж пересмотрим отдельно','Покажи только форму',
  ]);
  await open().send(send('Верни прежние направляющие, стяжки и ручки'));
  await open().work();
  expect(last()).toMatchObject({status:'completed',revisionId,hasAssembly:true});
  expect(last().mountPending).not.toBe(true);
  const {trial}=await open().restore();
  expect(trial).toMatchObject({revisionId,sourceSha,basis:{runner:{runnerAxes:2},joints:{axes:2}},
    hardware:{items:[{key:'A',id:'one'},{key:'B',id:'one'}]}});
  expect(trial!.sha256).not.toBe(old.sha);
  expect((await open().restore(old.baseRevisionId)).trial?.sha256).toBe(old.sha);
  expect(calculate).toHaveBeenCalledTimes(2);
  expect(await open().revisions()).toHaveLength(2);
});

test('ребёнок из выбранной старой редакции после отказа не переходит к последней редакции',async()=>{
  const {open,last,pause,contexts,calculate}=await setupResume([create,'Первый',create,'Второй',create,'отказ','Третий']);
  await open().send(send('Шкаф'));
  await open().work();
  const baseRevisionId=String(last().revisionId);
  await open().send(send('Увеличь ширину'));
  await open().work();
  const other=String(last().revisionId);
  expect(other).not.toBe(baseRevisionId);
  await open().send({...send('Сделай выше первоначальный шкаф'),baseRevisionId});
  await open().work();
  const id=await pause();
  const work=await open().working(id,Number(last().recoverySeq));
  expect(work?.snapshot.parentId).toBe(baseRevisionId);
  expect(await open().revisions()).toHaveLength(2);
  await open().send({...send('Заверши'),resumeJobId:id});
  await open().work();
  expect(last()).toMatchObject({status:'completed',revisionId:work!.snapshot.id,parentId:baseRevisionId});
  const versions=await open().revisions();
  expect(versions).toHaveLength(3);
  expect(versions.find(v=>v.id===work!.snapshot.id)?.parentId).toBe(baseRevisionId);
  expect(userTexts(contexts.at(-1)!.messages)).toEqual(['Шкаф','Сделай выше первоначальный шкаф','Заверши']);
  expect(calculate).toHaveBeenCalledTimes(3);
});

test('отмена после уточнения возвращает именно выбранную сборку, даже если вопрос содержал скрытую правку',async()=>{
  const rig=await setupResume([...mounted,'Первый',create,'Второй',replan,ask,'отказ','Рассказываю']);
  const {open,last,contexts,pause}=rig;
  const {baseRevisionId,baseJobId,sha}=await initial(rig);
  await open().send(send('Сделай второй вариант'));
  await open().work();
  expect(last().revisionId).not.toBe(baseRevisionId);
  await open().send({...send('Перепроектируй задник первого варианта'),baseRevisionId,baseJobId});
  await open().work();
  expect(last()).toMatchObject({status:'questions',mountPending:true});
  expect(last().revisionId).not.toBe(baseRevisionId);
  await open().send(send('Да, ручки оставь'));
  await open().work();
  const id=await pause();
  await open().stop(id);
  const selected=await open().restore();
  expect(selected.snapshot?.id).toBe(baseRevisionId);
  expect(selected.trial?.sha256).toBe(sha);
  expect(await open().revisions()).toHaveLength(2);
  await open().send(send('Расскажи о выбранной сборке'));
  await open().work();
  expect(userTexts(contexts.at(-1)!.messages)).toEqual(['Ящик с двумя ручками','Расскажи о выбранной сборке']);
  expect(last()).toMatchObject({revisionId:baseRevisionId,carriedJobId:baseJobId});
});

test('прерванная установка одних направляющих не становится полной сборкой после продолжения',async()=>{
  const rig=await setupResume([...mounted,'Первый',replan,runner,'отказ','Оставил до проверки']);
  const {open,last,pause,calculate,entries}=rig;
  const old=await initial(rig);
  await open().send(send('Перепроектируй и поставь прежний комплект на новый задник'));
  await open().work();
  const id=await pause();
  expect(last().hasAssembly).not.toBe(true);
  expect(last().ref).toBeUndefined();
  const steps=entries.filter(row=>row.event.kind==='checkpoint'&&row.event.jobId===id);
  expect(steps.map(row=>row.event.stage)).toEqual(['shape','runners']);
  expect(last().recoverySeq).toBe(steps[0].seq);
  expect(await open().working(id,steps[1].seq)).toBeUndefined();
  expect(await open().revisions()).toHaveLength(1);
  await open().send({...send('До проверки больше ничего не ставь'),resumeJobId:id});
  await open().work();
  expect(last()).toMatchObject({status:'completed',mountPending:true,parentId:old.baseRevisionId});
  expect(last().hasAssembly).not.toBe(true);
  expect(last().carriedJobId).toBeUndefined();
  expect((await open().restore()).trial).toBeUndefined();
  expect((await open().restore(old.baseRevisionId)).trial?.sha256).toBe(old.sha);
  expect(calculate).toHaveBeenCalledTimes(2);
});
