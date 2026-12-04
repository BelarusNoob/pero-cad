import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorText, unconfirmedResponse } from './api';

export type SessionExpired = (error: ApiError) => void;

export function useCadRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  needsPoll: (value: T) => boolean,
  onExpired: SessionExpired,
  enabled = true,
) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      try {
        const value = await read(abort.signal);
        if (abort.signal.aborted) return;
        setData(value);
        setError('');
        if (needsPoll(value)) timer = window.setTimeout(refresh, 1250);
      } catch (failure) {
        if (abort.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) {
          onExpired(failure);
          return;
        }
        setError(errorText(failure));
        if (unconfirmedResponse(failure)) timer = window.setTimeout(refresh, 3500);
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [read, needsPoll, onExpired, epoch, enabled]);

  const refresh = useCallback((next?: T) => {
    if (next !== undefined) setData(next);
    setError('');
    setEpoch(value => value + 1);
  }, []);
  return { data, error, refresh };
}
