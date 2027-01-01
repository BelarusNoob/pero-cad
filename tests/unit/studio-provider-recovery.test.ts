import {randomUUID} from 'node:crypto';
import {expect} from 'vitest';
import {PauseConflict,ScreenConflict} from '../../studio/agent/session.js';
import {test,create,mounted,ask,send,userTexts,setupResume} from './studio-recovery-fixture.js';

test('не теряет проверенный монтаж, очередь и уточнение, не выдаёт незавершённый файл',async()=>{
  const rig=await setupResume([...mounted,'отказ','Закончил','Изменил']);
  const {open,entries,contexts,calculate,pause,last,archive,scope}=rig;
  await open().send(send('Тумба'));
  await open().send({...send('Потом поменяй фасад'),mode:'queue'});
  rig.before(async step=>{
    if(step==='отказ')await open().send(send('При этом верх светлый'));
  });
  await open().work();
  await open().work();
  expect(contexts).toHaveLength(5);
  const stopped=await pause();
  const failed=last(),seq=Number(failed.recoverySeq);
  expect(failed.ref).toBeUndefined();
  expect(failed.revisionId).toBeUndefined();
  expect(failed.heldJobId).toBe(stopped);
  expect(entries[seq-1].event).toMatchObject({kind:'checkpoint',jobId:stopped,stage:'hardware'});
  const view=await open().working(stopped,seq);
  expect(view?.trial?.sha256).toBeDefined();
  const saved=await archive.load(scope,String(failed.recoveryRef));
  expect(saved.trial?.b3d.equals(view!.trial!.b3d)).toBe(true);
  expect(saved.history.filter(m=>m.role==='toolResult')).toHaveLength(4);
  expect(JSON.stringify(saved.history)).not.toContain('не публиковать');
  expect(JSON.stringify(await open().events())).not.toMatch(/recoveryRef|recoveryInputs|recoveryRevisionId|mountPlanRef|heldJobId/);
  expect(await open().revisions()).toEqual([]);
  expect((await open().restore()).snapshot).toBeUndefined();
  await expect(open().restore(view!.snapshot.id)).rejects.toThrow();
  for(const old of entries.filter(e=>e.event.kind==='checkpoint'&&e.seq!==seq))
    expect(await open().working(stopped,old.seq)).toBeUndefined();
  const post={...send('Продолжить','second'),resumeJobId:stopped};
  await expect(open().send({...post,mode:'queue'})).rejects.toBeInstanceOf(PauseConflict);
  await expect(open().send({...post,resumeJobId:randomUUID()})).rejects.toBeInstanceOf(PauseConflict);
  const screen={source:'working' as const,checkpointSeq:seq,turnSeq:entries.length,jobId:stopped,
    revisionId:view!.snapshot.id,sha256:view!.trial!.sha256,frame:{grid:false,xray:true,dimensions:false,jpeg:'YWJj'}};
  await expect(open().send({...post,screen:{...screen,sha256:'c'.repeat(64)}})).rejects.toBeInstanceOf(ScreenConflict);
  const cmd={...post,screen};
  await open().send(cmd);
  await open().send(cmd);
  expect(last()).toMatchObject({kind:'input',join:null,resumeJobId:stopped});
  expect((await open().working(stopped,seq))?.trial?.sha256).toBe(view!.trial!.sha256);
  await expect(open().send({...cmd,id:randomUUID()})).rejects.toThrow();
  await open().work();
  expect(contexts).toHaveLength(7);
  expect(rig.authors).toEqual(['first','second','first']);
  const resume=contexts[5],resumed=JSON.stringify(resume.messages);
  expect(userTexts(resume.messages).slice(0,2)).toEqual(['Тумба','При этом верх светлый']);
  expect(userTexts(resume.messages).at(-1)).toContain('Продолжить');
  expect(resumed).toContain('YWJj');
  expect(resumed).not.toContain('не публиковать');
  expect(userTexts(contexts[6].messages).at(-1)).toBe('Потом поменяй фасад');
  expect(resume.messages.filter(m=>m.role==='toolResult')).toHaveLength(4);
  expect(calculate).toHaveBeenCalledOnce();
  const done=entries.find(e=>e.event.answer==='Закончил')!.event;
  expect(done).toMatchObject({status:'completed',hasAssembly:true,heldJobId:stopped,parentId:null,revisionId:view!.snapshot.id});
  expect((await archive.load(scope,String(done.ref))).trial?.b3d.equals(view!.trial!.b3d)).toBe(true);
  expect(await open().working(stopped,seq)).toBeUndefined();
  expect(await open().revisions()).toHaveLength(1);
});

test('продолжает после двух отказов и вопроса, подтверждая первую и единственную сборку',async()=>{
  const {open,entries,contexts,calculate,pause,last,archive,scope}=await setupResume([...mounted,'отказ','отказ',ask,'Закончил']);
  await open().send(send('Собери'));
  await open().work();
  const first=await pause(),seq=Number(last().recoverySeq);
  const file=await open().working(first,seq);
  await open().send({...send('Заверши'),resumeJobId:first});
  await open().work();
  const second=await pause();
  expect(second).not.toBe(first);
  expect(last()).toMatchObject({recoverySeq:seq,heldJobId:first});
  expect((await open().working(first,seq))?.trial?.sha256).toBe(file!.trial!.sha256);
  await open().send({...send('Дальше'),resumeJobId:second});
  await open().work();
  expect(last()).toMatchObject({status:'questions',heldJobId:first});
  expect(await open().revisions()).toEqual([]);
  await open().send(send('Да'));
  await open().work();
  expect(last()).toMatchObject({status:'completed',hasAssembly:true,heldJobId:first,revisionId:file!.snapshot.id});
  expect((await archive.load(scope,String(last().ref))).trial?.sha256).toBe(file!.trial!.sha256);
  expect(userTexts(contexts.at(-1)!.messages)).toEqual(['Собери','Заверши','Дальше','Да']);
  expect(entries.filter(e=>e.event.kind==='checkpoint'&&e.event.stage==='hardware')).toHaveLength(1);
  expect(calculate).toHaveBeenCalledOnce();
});

test('при отказе до вызова инструмента не пересылает задание, ждёт явной команды или отмены',async()=>{
  const {open,pause,contexts,last,calculate}=await setupResume(['отказ',create,'Закончил']);
  await open().send(send('Собери шкаф'));
  await open().work();
  const id=await pause();
  expect(last().recoveryRef).toBeUndefined();
  expect(last().recoverySeq).toBeUndefined();
  expect(calculate).not.toHaveBeenCalled();
  await open().send({...send('Повторить запрос'),resumeJobId:id});
  await open().work();
  expect(userTexts(contexts[1].messages)).toEqual(['Собери шкаф','Повторить запрос']);
  expect((await open().revisions())).toHaveLength(1);
  await open().send(send('Спасибо'));
  await open().work();
  expect((await open().dispatchState()).paused).toBe(false);
});

test('при возврате сохраняет прежнюю редакцию и не использует отменённые требования',async()=>{
  const {open,last,contexts,calculate,pause}=await setupResume([create,'Первый',create,'отказ','Ответ']);
  await open().send(send('Тумба'));
  await open().work();
  const original=last();
  await open().send(send('Сделай две секции'));
  await open().send({...send('Отложенная правка'),mode:'queue'});
  await open().work();
  const stopped=await pause();
  const seq=Number(last().recoverySeq);
  const next=await open().working(stopped,seq);
  expect(next?.snapshot.id).not.toBe(original.revisionId);
  await open().stop(stopped);
  expect((await open().restore()).snapshot?.id).toBe(original.revisionId);
  expect(await open().working(stopped,seq)).toBeUndefined();
  await open().send(send('Напомни размеры'));
  await open().work();
  expect(userTexts(contexts.at(-1)!.messages)).toEqual(['Тумба','Напомни размеры']);
  expect(calculate).toHaveBeenCalledTimes(2);
  expect(await open().revisions()).toHaveLength(1);
});

test('при отзыве права автора до продолжения не передаёт его незавершённый ход другому поставщику',async()=>{
  const {open,contexts,known,pause,authors,last}=await setupResume([create,'отказ','Нельзя']);
  await open().send(send('Первоначальный эскиз'));
  await open().work();
  const stopped=await pause();
  await open().send({...send('Продолжить','second'),resumeJobId:stopped});
  known.delete('first');
  await open().work();
  expect(contexts).toHaveLength(2);
  expect(authors).toEqual(['first']);
  expect(last()).toMatchObject({kind:'end',status:'cancelled'});
  expect(await open().revisions()).toHaveLength(0);
});

test('подмена архива или номера точки не передаёт модель в новую команду',async()=>{
  const {open,contexts,entries,pause,last}=await setupResume([create,'отказ','Нельзя']);
  await open().send(send('Стол'));
  await open().work();
  const jobId=await pause(),seq=Number(last().recoverySeq);
  last().recoveryRef=entries[seq-1].event.ref;
  expect(await open().working(jobId,seq)).toBeUndefined();
  await open().send({...send('Продолжить'),resumeJobId:jobId});
  await open().work();
  expect(contexts).toHaveLength(2);
  expect(await open().revisions()).toHaveLength(0);
  const retry=await pause();
  await expect(open().send({...send('Продолжить'),resumeJobId:retry})).rejects.toBeInstanceOf(PauseConflict);
  expect(last()).toMatchObject({recoveryBlocked:true});
  await open().stop(retry);
  expect((await open().dispatchState()).paused).toBe(false);
});
