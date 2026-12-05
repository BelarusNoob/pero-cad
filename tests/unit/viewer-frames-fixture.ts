export function createViewerFrames() {
  let nextId = 0;
  const queued = new Map<number, FrameRequestCallback>();

  return {
    requestAnimationFrame(callback: FrameRequestCallback) {
      const id = ++nextId;
      queued.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      queued.delete(id);
    },
    get pending() { return queued.size; },
    tick(time: number) {
      for (const id of [...queued.keys()]) {
        const callback = queued.get(id);
        queued.delete(id);
        callback?.(time);
      }
    },
  };
}
