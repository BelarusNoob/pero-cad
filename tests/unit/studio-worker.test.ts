import type { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StudioBackend } from '../../studio/agent/service.js';
import { StudioAccess } from '../../studio/server/access.js';
import { dispatchOne } from '../../studio/server/dispatch.js';
import { runStudioWorker } from '../../studio/server/worker.js';

vi.mock('../../studio/server/dispatch.js',()=>({dispatchOne:vi.fn()}));
const dispatch=vi.mocked(dispatchOne);
const workspaceId='team';
const userId='employee:owner';
const scope={workspaceId,itemId:'unit'};
const backend:StudioBackend={
  pool:{} as Pool,privateArchive:'unused',exporter:'unused',kernel:{runtime:'vm',image:'sha256:'+'1'.repeat(64)},
  resolveProfile(){throw Error('Не требуется');},resolver:async()=>{throw Error('Не требуется');},
};
function context(){
  const stop=new AbortController();
  const onReport=vi.fn(async()=>{});
  const onError=vi.fn();
  const config={workspaceId,userId,backend,signal:stop.signal,onReport,onError};
  return {config,onReport,onError,stop};
}

beforeEach(()=>{
  vi.useFakeTimers();
  dispatch.mockReset().mockResolvedValue(false);
});
afterEach(()=>{
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('при простое не держит процесс занятым, после работы сразу проверяет очередь и останавливается без ожидания',async()=>{
  const {config,onReport,onError,stop}=context();
  dispatch.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const process=runStudioWorker(config);
  await vi.advanceTimersByTimeAsync(499);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(onReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(onReport).toHaveBeenCalledTimes(1);
  stop.abort();
  await process;
  expect(vi.getTimerCount()).toBe(0);
  expect(onError).not.toHaveBeenCalled();
  expect(dispatch.mock.calls[0][2]).toBe(stop.signal);
});

it('в локальной области выполняет только команды своего пользователя с учётом дополнительной проверки',async()=>{
  const {config,stop}=context();
  const extra=vi.fn(async()=>true);
  const source={...backend,mayRun:extra};
  const process=runStudioWorker({...config,backend:source});
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();await process;
  const check=dispatch.mock.calls[0][1].mayRun!;
  expect(await check(scope,userId)).toBe(true);
  expect(await check({...scope,workspaceId:'other'},userId)).toBe(false);
  expect(await check(scope,'other')).toBe(false);
  extra.mockResolvedValue(false);
  expect(await check(scope,userId)).toBe(false);
  expect(extra).toHaveBeenCalledTimes(2);
  expect(source.mayRun).toBe(extra);
});

it('заново проверяет приглашение, статус администратора и право на изменение каждого изделия',async()=>{
  const {config,stop}=context();
  const invites=new Map([[userId,'test']]);
  const admins=new Set<string>();
  const extra=vi.fn(async()=>true);
  const role=vi.spyOn(StudioAccess.prototype,'permission').mockResolvedValue(null);
  const process=runStudioWorker({workspaceId,backend:{...backend,mayRun:extra},signal:config.signal,
    team:{invites,systemAdministratorOwners:admins}});
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();await process;
  const check=dispatch.mock.calls[0][1].mayRun!;
  expect(await check(scope,userId)).toBe(false);
  role.mockResolvedValue('owner');
  expect(await check(scope,userId)).toBe(true);
  admins.add(userId);
  role.mockResolvedValue('admin');
  extra.mockResolvedValue(false);
  expect(await check(scope,userId)).toBe(false);
  expect(role).toHaveBeenLastCalledWith({workspaceId,userId,admin:true},scope.itemId);
  invites.delete(userId);
  expect(await check(scope,userId)).toBe(false);
  expect(role).toHaveBeenCalledTimes(3);
  expect(extra).toHaveBeenCalledTimes(2);
});

it('не раскрывает причину сбоя, делает паузу и разделяет сбой диспетчера и отчёта',async()=>{
  const {config,onError,onReport,stop}=context();
  dispatch.mockRejectedValueOnce(Error('Служебное сообщение')).mockResolvedValueOnce(true);
  onReport.mockRejectedValueOnce(Error('Не для выдачи'));
  const process=runStudioWorker(config);
  await vi.advanceTimersByTimeAsync(499);
  expect(onError.mock.calls).toEqual([['dispatch']]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(501);
  expect(onError.mock.calls).toEqual([['dispatch'],['report']]);
  expect(dispatch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(onReport).toHaveBeenCalledTimes(1);
  stop.abort();await process;
});

it('штатное завершение во время запроса не выдаёт ошибку и не запускает другой ход',async()=>{
  const {config,onError,onReport,stop}=context();
  dispatch.mockImplementationOnce(async()=>{stop.abort();throw Error('Остановлено');});
  await runStudioWorker(config);
  await runStudioWorker(config);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(onReport).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
