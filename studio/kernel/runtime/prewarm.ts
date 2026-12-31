type Send = (data: Buffer) => void;
type Boot = (ready: (send: Send) => void, stop: AbortSignal) => Promise<Buffer>;
type Outcome = { data: Buffer } | { error: unknown };
type Machine = {
  ready: () => boolean;
  assign: (data: Buffer, deadline: number, signal?: AbortSignal) => void;
  cancel: () => void;
  done: Promise<Outcome>;
};

const cancelled = () => new DOMException('Расчёт отменён', 'AbortError');
const timedOut = () => new DOMException('Истекло время расчёта', 'TimeoutError');

// Очередь ведёт хост. Слот до завершения очистки принадлежит ровно одному
// процессу, а таймеры и обработчики отмены замкнуты на его собственный сигнал.
export function createVmSlot(boot: Boot, timeoutMs: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fff_ffff)
    throw Error('Некорректный срок подготовки ВМ');
  let closed = false;
  let fatal: AggregateError | undefined;

  function launch(): Machine {
    const stop = new AbortController();
    const bootDeadline = performance.now() + timeoutMs;
    const warm = setTimeout(() => cancel(timedOut()), timeoutMs);
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let detach: (() => void) | undefined;
    let send: Send | undefined;
    let pending: Buffer | undefined;
    let requestDeadline: number | undefined;
    let sent = false;
    let finished = false;

    function release() {
      clearTimeout(warm);
      clearTimeout(requestTimer);
      detach?.();
      detach = send = pending = undefined;
    }

    function cancel(reason: unknown = cancelled()) {
      if (finished || stop.signal.aborted) return;
      release();
      stop.abort(reason);
    }

    function dispatch() {
      if (!send || !pending || requestDeadline === undefined || sent || stop.signal.aborted || finished) return;
      if (performance.now() >= requestDeadline) return cancel(timedOut());
      const write = send, data = pending;
      sent = true;
      send = pending = undefined;
      try { write(data); }
      catch (error) { cancel(error); }
    }

    function ready(write: Send) {
      if (send || sent || finished || stop.signal.aborted) return;
      if (performance.now() >= bootDeadline) return cancel(timedOut());
      clearTimeout(warm);
      send = write;
      dispatch();
    }

    function assign(data: Buffer, deadline: number, signal?: AbortSignal) {
      if (finished || stop.signal.aborted || requestDeadline !== undefined)
        throw Error('Вычислитель занят');
      requestDeadline = deadline;
      pending = Buffer.from(data);
      requestTimer = setTimeout(() => cancel(timedOut()), Math.max(0, Math.ceil(deadline - performance.now())));
      if (signal) {
        const abort = () => cancel(signal.reason?.name === 'TimeoutError' ? signal.reason : cancelled());
        signal.addEventListener('abort', abort, {once:true});
        detach = () => signal.removeEventListener('abort', abort);
        if (signal.aborted) return abort();
      }
      dispatch();
    }

    // Не оставляем отклонённое обещание без потребителя при фоновом прогреве.
    // Результат boot, в том числе синхронный сбой, обрабатывается после
    // назначения current. До этого момента новую ВМ запускать нельзя.
    const start = async () => boot(ready, stop.signal);
    const done = start().then<Outcome, Outcome>(data => ({data}), error => ({error})).then(outcome => {
      // Завершение процесса может попасть в очередь микрозадач до таймера,
      // срок которого уже истёк во время синхронной обработки вывода.
      const expired = requestDeadline !== undefined && performance.now() >= requestDeadline;
      finished = true;
      release();
      if ('error' in outcome && outcome.error instanceof AggregateError) fatal = outcome.error;
      current = !closed && !fatal && requestDeadline !== undefined ? launch() : undefined;
      if (fatal) return {error:fatal};
      if (stop.signal.aborted) return {error:stop.signal.reason};
      if (expired) return {error:timedOut()};
      if ('data' in outcome && !sent) return {error:Error('ВМ завершила работу без задания')};
      return outcome;
    });
    return {ready: () => !!send && requestDeadline === undefined, assign, cancel, done};
  }

  let current: Machine | undefined = launch();
  return {
    ready: () => current?.ready() ?? false,
    async run(data: Buffer, signal?: AbortSignal): Promise<Buffer> {
      const deadline = performance.now() + timeoutMs;
      if (fatal) throw fatal;
      if (closed) throw Error('Вычислитель остановлен');
      if (signal?.aborted) throw signal.reason?.name === 'TimeoutError' ? signal.reason : cancelled();
      const vm = current ??= launch();
      vm.assign(data, deadline, signal);
      const outcome = await vm.done;
      if ('error' in outcome) throw outcome.error;
      return outcome.data;
    },
    async close(): Promise<void> {
      closed = true;
      const vm = current;
      vm?.cancel();
      await vm?.done;
      if (fatal) throw fatal;
    },
  };
}
