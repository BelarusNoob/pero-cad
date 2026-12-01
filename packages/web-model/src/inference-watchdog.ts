import { modelError } from './spec.js';

export function inferenceCancelled() {
  return modelError('PROVIDER_CANCELLED', 'Запрос к модели отменён.');
}

/** A healthy stream may run for its full model output. Only a quiet connection or
 * an explicit client deadline or cancellation ends it. Protocol keep-alives are not model output. */
export function createInferenceWatchdog(deadline: number, caller?: AbortSignal) {
  const idleMs = 5 * 60_000;
  const controller = new AbortController();
  let lastActivity = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let abortedByCaller = false;

  function close() {
    closed = true;
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
  function abort() {
    close();
    controller.abort();
  }
  function cancel() {
    if (closed) return;
    abortedByCaller = true;
    abort();
  }
  function throwIfCancelled() {
    if (abortedByCaller) throw inferenceCancelled();
  }
  function check() {
    if (closed) return;
    const remaining = Math.min(deadline, lastActivity + idleMs) - Date.now();
    if (!(remaining > 0)) return abort();
    timer = setTimeout(check, remaining).unref();
  }
  function touch() {
    if (closed) return;
    const now = Date.now();
    if (now >= deadline || now - lastActivity >= idleMs) return abort();
    lastActivity = now;
  }
  if (caller?.aborted) cancel();
  else caller?.addEventListener('abort', cancel, { once: true });
  check();
  return { signal: controller.signal, get abortedByCaller() { return abortedByCaller; }, touch, abort, close, throwIfCancelled };
}
