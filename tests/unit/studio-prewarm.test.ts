import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVmSlot } from '../../studio/kernel/runtime/prewarm.js';

type Vm = {
  stop: AbortSignal;
  ready: (send?: (data: Buffer) => void) => void;
  complete: (result: Buffer) => void;
  fail: (error: Error) => void;
  received: Buffer[];
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const data = Buffer.from('только для одной ВМ');
const result = Buffer.from('готово');
const tick = () => vi.advanceTimersByTimeAsync(0);

function stand() {
  const machines: Vm[] = [];
  const slot = createVmSlot((ready, stop) => new Promise<Buffer>((complete, fail) => {
    const received: Buffer[] = [];
    machines.push({stop, complete, fail, received, ready: (send = packet => { received.push(packet); }) => ready(send)});
  }), 100);
  async function close() {
    const drain = slot.close();
    machines.at(-1)?.fail(new DOMException('Остановка', 'AbortError'));
    await drain;
    expect(vi.getTimerCount()).toBe(0);
  }
  return {slot, machines, close};
}

it('сразу готовит одну ВМ, не посылает пустое задание и не учитывает простой в длительности запроса', async () => {
  const {slot, machines, close} = stand();
  expect(machines).toHaveLength(1);
  expect(slot.ready()).toBe(false);
  const a = machines[0];
  a.ready();
  expect(slot.ready()).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  expect(a.stop.aborted).toBe(false);
  expect(a.received).toHaveLength(0);
  const client = new AbortController();
  const first = slot.run(data, client.signal);
  expect(slot.ready()).toBe(false);
  await expect(slot.run(Buffer.from('лишнее'))).rejects.toThrow();
  expect(a.received).toEqual([data]);
  await vi.advanceTimersByTimeAsync(99);
  expect(machines).toHaveLength(1);
  a.complete(result);
  await expect(first).resolves.toEqual(result);
  expect(getEventListeners(client.signal, 'abort')).toHaveLength(0);
  expect(machines).toHaveLength(2);
  const b = machines[1];
  client.abort();
  b.ready();
  a.ready();
  expect(b.stop.aborted).toBe(false);
  expect(b.received).toHaveLength(0);
  const second = slot.run(result);
  b.complete(data);
  await expect(second).resolves.toEqual(data);
  expect(a.received).toEqual([data]);
  expect(b.received).toEqual([result]);
  expect(machines).toHaveLength(3);
  await close();
});

it('принимает запрос в процессе загрузки, а готовность не сбрасывает его срок', async () => {
  const {slot, machines, close} = stand();
  const a = machines[0];
  await vi.advanceTimersByTimeAsync(20);
  const pending = slot.run(data);
  const expired = expect(pending).rejects.toMatchObject({name:'TimeoutError'});
  await vi.advanceTimersByTimeAsync(70);
  expect(a.received).toHaveLength(0);
  a.ready();
  expect(a.received).toEqual([data]);
  await vi.advanceTimersByTimeAsync(29);
  expect(a.stop.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.stop.reason).toMatchObject({name:'TimeoutError'});
  expect(machines).toHaveLength(1);
  a.complete(result);
  await expired;
  expect(machines).toHaveLength(2);
  await close();
});

it('до READY отдельный срок ожидания загрузки действует и при позднем назначении', async () => {
  const {slot, machines, close} = stand();
  await vi.advanceTimersByTimeAsync(80);
  const expired = expect(slot.run(data)).rejects.toMatchObject({name:'TimeoutError'});
  await vi.advanceTimersByTimeAsync(20);
  const a = machines[0];
  expect(a.stop.reason).toMatchObject({name:'TimeoutError'});
  a.ready();
  expect(a.received).toHaveLength(0);
  a.fail(a.stop.reason);
  await expired;
  expect(machines).toHaveLength(2);
  await close();
});

it('не трогает свободную ВМ при заранее отменённом запросе и не отправляет пакет после отмены ожидания', async () => {
  const {slot, machines, close} = stand();
  const a = machines[0];
  await expect(slot.run(data, AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
  expect(a.stop.aborted).toBe(false);
  const client = new AbortController();
  const aborted = expect(slot.run(data, client.signal)).rejects.toMatchObject({name:'AbortError'});
  client.abort();
  expect(a.stop.aborted).toBe(true);
  a.ready();
  expect(a.received).toHaveLength(0);
  expect(machines).toHaveLength(1);
  a.fail(a.stop.reason);
  await aborted;
  expect(machines).toHaveLength(2);
  expect(getEventListeners(client.signal, 'abort')).toHaveLength(0);
  await close();
});

it('после отмены отправленной заявки ждёт очистку, не повторяет пакет и не принимает запоздалый результат', async () => {
  const {slot, machines, close} = stand();
  const a = machines[0];
  a.ready();
  const client = new AbortController();
  const aborted = expect(slot.run(data, client.signal)).rejects.toMatchObject({name:'AbortError'});
  client.abort();
  await tick();
  await expect(slot.run(result)).rejects.toThrow();
  expect(a.received).toEqual([data]);
  expect(machines).toHaveLength(1);
  a.complete(result);
  await aborted;
  machines[1].ready();
  expect(machines[1].received).toHaveLength(0);
  await close();
});

it('останавливает неудачный прогрев без циклических перезапусков и возобновляет подготовку по запросу', async () => {
  const {slot, machines, close} = stand();
  await vi.advanceTimersByTimeAsync(100);
  expect(machines[0].stop.aborted).toBe(true);
  machines[0].fail(machines[0].stop.reason);
  await vi.advanceTimersByTimeAsync(500);
  expect(machines).toHaveLength(1);
  expect(slot.ready()).toBe(false);
  const assigned = slot.run(data);
  expect(machines).toHaveLength(2);
  machines[1].ready();
  machines[1].complete(result);
  await expect(assigned).resolves.toEqual(result);
  machines[2].fail(new Error('Ошибка при старте'));
  await vi.advanceTimersByTimeAsync(500);
  expect(machines).toHaveLength(3);
  await close();
});

it.each([true,false])('запрещает новую ВМ при сбое очистки и сообщает причину даже после отмены, заявка %s', async active => {
  const {slot, machines} = stand();
  const issue = new AggregateError([new Error('rm')], 'Не подтверждена очистка');
  issue.name = 'AbortError';
  const client = new AbortController();
  const rejected = active ? expect(slot.run(data, client.signal)).rejects.toBe(issue) : undefined;
  client.abort();
  machines[0].fail(issue);
  await rejected;
  await tick();
  await expect(slot.run(data)).rejects.toBe(issue);
  await expect(slot.close()).rejects.toBe(issue);
  expect(slot.ready()).toBe(false);
  expect(machines).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('сбой отправки завершает только эту заявку и не вызывает повторную отправку', async () => {
  const {slot, machines, close} = stand();
  const error = new Error('Ввод закрыт');
  const write = vi.fn(() => { throw error; });
  const a = machines[0];
  const rejected = expect(slot.run(data)).rejects.toBe(error);
  expect(() => a.ready(write)).not.toThrow();
  expect(a.stop.aborted).toBe(true);
  a.fail(a.stop.reason);
  await rejected;
  expect(write).toHaveBeenCalledTimes(1);
  machines[1].ready();
  expect(machines[1].received).toHaveLength(0);
  await close();
});

it('одновременные close ждут остановки, не возобновляют загрузку и не оставляют слушателей', async () => {
  const {slot, machines} = stand();
  const client = new AbortController();
  const a = machines[0];
  const aborted = expect(slot.run(data, client.signal)).rejects.toMatchObject({name:'AbortError'});
  let closed = false;
  const drain = Promise.all([slot.close(),slot.close()]).then(() => { closed = true; });
  await tick();
  expect(closed).toBe(false);
  expect(a.stop.aborted).toBe(true);
  a.ready();
  await expect(slot.run(data)).rejects.toThrow();
  expect(a.received).toHaveLength(0);
  a.fail(a.stop.reason);
  await aborted;
  await drain;
  expect(getEventListeners(client.signal,'abort')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(machines).toHaveLength(1);
  await expect(slot.run(data)).rejects.toThrow();
});

it('перехватывает синхронный сбой запуска и не выдаёт ответ процесса, которому не было отправлено задание', async () => {
  let starts = 0;
  let finish: ((data:Buffer)=>void) | undefined;
  const slot = createVmSlot((_ready, stop) => {
    if (++starts === 1) throw Error('Нет образа');
    return new Promise<Buffer>((resolve,reject) => {
      finish = resolve;
      stop.addEventListener('abort', () => reject(stop.reason), {once:true});
    });
  },100);
  await tick();
  const pending = slot.run(data);
  finish!(result);
  await expect(pending).rejects.toThrow();
  expect(starts).toBe(3);
  await slot.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('поздний ответ не проходит до срабатывания задержанного планировщиком таймера', async () => {
  const {slot, machines, close} = stand();
  const a = machines[0];
  a.ready();
  const pending = slot.run(data);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 101);
  try {
    a.complete(result);
    await expect(pending).rejects.toMatchObject({name:'TimeoutError'});
  } finally {
    clock.mockRestore();
    await close();
  }
});
