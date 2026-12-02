import { useEffect, useRef, useState } from 'react';
import { actionKey, ApiError, unconfirmedResponse } from './api';
import type { SessionExpired } from './use-cad-read';

export function useCadMutation(onExpired: SessionExpired) {
  const running = useRef<AbortController | null>(null);
  const last = useRef<{ payload: string; key: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => running.current?.abort(), []);

  async function save<T>(payload: unknown, send: (key: string, signal: AbortSignal) => Promise<T>) {
    if (running.current) return;
    const controller = new AbortController();
    const signature = JSON.stringify(payload);
    const key = last.current?.payload === signature ? last.current.key : actionKey();
    last.current = { payload: signature, key };
    running.current = controller;
    setBusy(true);
    try {
      const result = await send(key, controller.signal);
      if (controller.signal.aborted) return;
      last.current = undefined;
      return result;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!unconfirmedResponse(failure)) last.current = undefined;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else throw failure;
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return { busy, save };
}
