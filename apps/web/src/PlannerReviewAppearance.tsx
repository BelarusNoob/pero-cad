import { LoaderCircle, Palette, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { count } from './format';
import { plannerApi } from './planner-api';
import type { PlannerProject, PlannerReviewSelection } from './planner-api';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';

const noPoll = () => false;

export function PlannerReviewAppearance({ project, disabled, onApply, onStaleBase, onExpired }: {
  project: PlannerProject;
  disabled: boolean;
  onApply: (selection: PlannerReviewSelection) => Promise<void>;
  onStaleBase: () => void;
  onExpired: SessionExpired;
}) {
  const { id, revision } = project;
  const [refreshing, setRefreshing] = useState(true);
  const [applying, setApplying] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    const result = await plannerApi.reviewAppearance(id, revision.id, signal);
    if (result.appearance && result.appearance.revisionId !== revision.id) {
      throw new ApiError(502, 'Сервер вернул выбор декоров другой редакции.');
    }
    if (!signal.aborted) setRefreshing(false);
    return result;
  }, [id, revision.id]);
  const selection = useCadRead(read, noPoll, onExpired);
  useEffect(() => () => pending.current?.abort(), []);

  function refresh() {
    setRefreshing(true);
    selection.refresh();
  }

  async function apply() {
    const current = selection.data?.appearance;
    if (pending.current || disabled || refreshing || selection.error || !current?.overrides.length) return;
    const controller = new AbortController();
    pending.current = controller;
    setApplying(true);
    setSubmitError('');
    try {
      await onApply(current);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setSubmitError(errorText(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        refresh();
        try {
          const latest = await plannerApi.project(id, controller.signal);
          if (!controller.signal.aborted && latest.revision.id !== revision.id) onStaleBase();
        } catch (readFailure) {
          if (!controller.signal.aborted && readFailure instanceof ApiError && readFailure.status === 401) onExpired(readFailure);
        }
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setApplying(false);
    }
  }

  const appearance = selection.error || refreshing ? undefined : selection.data?.appearance;
  const loading = refreshing && !selection.error;
  const changes = appearance?.overrides.length ?? 0;
  return <section className="planner-appearance" aria-label="Декоры обзора">
    <div className="cad-actions">
      <button className="button small secondary" type="button" disabled={loading || disabled || applying}
        onClick={() => { setSubmitError(''); refresh(); }}>
        {loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}Обновить выбор клиента
      </button>
      {appearance && <span className="muted" role="status">
        Выбор клиента · версия {appearance.appearanceVersion} · {count(changes, 'деталь', 'детали', 'деталей')}
      </span>}
      {!loading && !selection.error && !changes && <span className="muted">У этой редакции пока нет выбранных декоров.</span>}
      {!!changes && <button className="button small secondary" type="button" disabled={disabled || applying}
        onClick={() => void apply()}>
        {applying ? <LoaderCircle size={15} className="spin" /> : <Palette size={15} />}Применить декоры обзора
      </button>}
    </div>
    {selection.error && <p className="form-error" role="alert">{selection.error}</p>}
    {submitError && <p className="form-error" role="alert">{submitError}</p>}
  </section>;
}
