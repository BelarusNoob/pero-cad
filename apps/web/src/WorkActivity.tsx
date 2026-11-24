import { Activity, Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { ActivitySnapshot, ActivityStage, ActivityStep } from './types';

const publicStages = new Set<ActivityStage>(['queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save']);
type Connection = 'connecting' | 'live' | 'reconnecting' | 'polling';

function readEvent(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return;
  try {
    const value: unknown = JSON.parse(data);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* A malformed event cannot replace an accepted snapshot. */ }
}

function activitySnapshot(data: unknown, turnId: string): ActivitySnapshot | undefined {
  const event = readEvent(data);
  if (!event || event.turnId !== turnId || typeof event.sequence !== 'number' || !Number.isSafeInteger(event.sequence) ||
    event.sequence < 0 || typeof event.startedAt !== 'string' || !Number.isFinite(Date.parse(event.startedAt)) || !Array.isArray(event.steps)) return;

  const steps = new Map<number, ActivityStep>();
  for (const step of event.steps) {
    if (!step || typeof step !== 'object' || !Number.isSafeInteger(step.seq) || step.seq < 0 ||
      typeof step.at !== 'string' || !Number.isFinite(Date.parse(step.at)) || !publicStages.has(step.stage) ||
      typeof step.title !== 'string' || !step.title.trim()) continue;
    steps.set(step.seq, {
      seq: step.seq, at: step.at, stage: step.stage, title: step.title,
      detail: typeof step.detail === 'string' && step.detail.trim() ? step.detail : undefined,
    });
  }
  return { turnId, sequence: event.sequence, startedAt: event.startedAt, steps: [...steps.values()].sort((a, b) => a.seq - b.seq) };
}

function elapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function WaitTime({ start }: { start: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);
  return <span className="work-activity-time" aria-hidden="true" title="Время с момента принятия запроса">{elapsed(now - start)}</span>;
}

export function WorkActivity({ projectId, turnId, startedAt, onDone }: {
  projectId: string;
  turnId?: string;
  startedAt?: string;
  onDone: (projectId: string, turnId: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [connection, setConnection] = useState<Connection>(() => turnId && typeof EventSource !== 'undefined' ? 'connecting' : 'polling');
  const [snapshot, setSnapshot] = useState<ActivitySnapshot>();
  const [done, setDone] = useState(false);
  const detailId = useId();

  useEffect(() => {
    if (!turnId || typeof EventSource === 'undefined') return;
    const url = `/api/web/projects/${encodeURIComponent(projectId)}/turns/${encodeURIComponent(turnId)}/activity`;
    const source = new EventSource(url);
    let closed = false;
    let lastSequence = -1;
    function activity(event: MessageEvent) {
      if (closed || source.readyState === EventSource.CLOSED) return;
      const next = activitySnapshot(event.data, turnId!);
      if (!next || next.sequence <= lastSequence) return;
      lastSequence = next.sequence;
      setConnection('live');
      setSnapshot(next);
    }
    function terminal(event: MessageEvent) {
      if (closed || readEvent(event.data)?.turnId !== turnId) return;
      closed = true;
      source.close();
      setDone(true);
      onDone(projectId, turnId!);
    }
    source.addEventListener('activity', activity);
    source.addEventListener('done', terminal);
    source.onopen = () => {
      if (closed) return;
      // The first full snapshot on a new connection is authoritative, including after a server restart.
      lastSequence = -1;
      setConnection('live');
    };
    source.onerror = () => {
      if (!closed) setConnection(source.readyState === EventSource.CLOSED ? 'polling' : 'reconnecting');
    };
    return () => {
      closed = true;
      source.removeEventListener('activity', activity);
      source.removeEventListener('done', terminal);
      source.onopen = null;
      source.onerror = null;
      source.close();
    };
  }, [projectId, turnId, onDone]);

  if (done) return null;
  const last = snapshot?.steps.at(-1);
  const earlier = snapshot?.steps.slice(0, -1).reverse() ?? [];
  const start = Date.parse(snapshot?.startedAt ?? startedAt ?? '');
  const waiting = connection === 'reconnecting' ? 'Восстанавливаем связь' :
    connection === 'connecting' ? 'Подключаемся к серверу' : 'Ждём данные сервера';
  const showWaiting = !last || connection === 'reconnecting' || connection === 'polling';

  return <section className="work-activity" aria-label="Ход работы">
    <button type="button" className="work-activity-toggle" aria-expanded={expanded} aria-controls={detailId}
      onClick={() => setExpanded(value => !value)}>
      <Activity size={16} aria-hidden="true" /><span className="work-activity-label">Ход работы</span>
      {Number.isFinite(start) && <WaitTime start={start} />}
      <ChevronDown size={15} className="work-activity-chevron" aria-hidden="true" />
    </button>
    <div className="work-activity-current" role="status" aria-atomic="true">
      <span className="work-activity-dot" aria-hidden="true" />
      <div><strong>{last?.title ?? waiting}</strong>{last && showWaiting && <small>{waiting}</small>}</div>
    </div>
    <div className="work-activity-details scrollable" id={detailId} hidden={!expanded}>
      {last?.detail && <p className="work-activity-detail">{last.detail}</p>}
      {earlier.length > 0 && <ol className="work-activity-steps" aria-label="Предыдущие шаги">
        {earlier.map(step => <li key={step.seq}>
          <Check size={13} aria-hidden="true" />
          <div><span>{step.title}</span>{step.detail && <p>{step.detail}</p>}</div>
          {Number.isFinite(start) && <time dateTime={step.at}>{elapsed(Date.parse(step.at) - start)}</time>}
        </li>)}
      </ol>}
    </div>
  </section>;
}
