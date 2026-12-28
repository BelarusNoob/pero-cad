import { useEffect, useRef, useState } from 'react';
import { actionKey, ApiError, unconfirmedResponse } from './api';
import type { SessionExpired } from './use-cad-read';

export function useCadMutation(onExpired: SessionExpired, { keepUnconfirmed = false } = {}) {
  const running = useRef<AbortController | null>(null);
  const pending = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  function clearPending() { pending.current.clear(); }
  useEffect(() => () => {
    running.current?.abort();
    clearPending();
  }, []);

  async function save<T>(payload: unknown, send: (key: string, signal: AbortSignal) => Promise<T>) {
    if (running.current) return;
    const controller = new AbortController();
    const signature = JSON.stringify(payload);
    const key = pending.current.get(signature) ?? actionKey();
    // У обычной формы один черновик. У чата по фото их может быть несколько по редакциям.
    if (!keepUnconfirmed) clearPending();
    running.current = controller;
    setBusy(true);
    try {
      const result = await send(key, controller.signal);
      if (controller.signal.aborted) return;
      pending.current.delete(signature);
      return result;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) {
        clearPending();
        onExpired(failure);
        return;
      }
      if (unconfirmedResponse(failure)) pending.current.set(signature, key);
      else pending.current.delete(signature);
      throw failure;
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return { busy, save, clearPending };
}
