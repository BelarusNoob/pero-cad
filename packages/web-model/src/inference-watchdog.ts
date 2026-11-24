/** A healthy stream may run for its full model output. Only a quiet connection or
 * an explicit client deadline ends it. Protocol keep-alives are not model output. */
export function createInferenceWatchdog(deadline: number) {
  const idleMs = 5 * 60_000;
  const controller = new AbortController();
  let lastActivity = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  function close() {
    closed = true;
    clearTimeout(timer);
  }
  function abort() {
    close();
    controller.abort();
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
  check();
  return { signal: controller.signal, touch, abort, close };
}
