import type { ActivityStage, Job, WebActivity } from './types.js';

const MAX_STEPS = 32;
const STAGES = new Set<ActivityStage>([
  'queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save',
]);

export interface ActivityRef {
  turnId: string;
  projectId: string;
  startedAt: string;
}

export interface ActivityTurn extends ActivityRef {
  pending: boolean;
  leaseToken: string | null;
  attempts: number;
}

interface Step {
  seq: number;
  at: string;
  stage: ActivityStage;
  title: string;
  detail?: string;
}

export interface ActivitySnapshot {
  turnId: string;
  sequence: number;
  startedAt: string;
  steps: Step[];
}

interface Observer {
  sessionHash?: string;
  activity(snapshot: ActivitySnapshot): void;
  done(): void;
  close(): void;
}

interface Lease {
  token: string;
  attempts: number;
  expires: number;
  timer: NodeJS.Timeout;
}

interface Channel extends ActivityRef {
  sequence: number;
  steps: Array<Step & { updateKey?: string }>;
  observers: Set<Observer>;
  lease?: Lease;
}

function cleanText(input: unknown, limit: number): string | undefined {
  if (typeof input !== 'string') return undefined;
  const text = input.slice(0, limit * 4).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, limit).join('') || undefined;
}

function snapshot(channel: Channel): ActivitySnapshot {
  const { turnId, sequence, startedAt } = channel;
  const steps = channel.steps.map(({ updateKey: _key, ...step }) => step);
  return { turnId, sequence, startedAt, steps };
}

function jobRef(job: Job): ActivityRef {
  return { turnId: job.id, projectId: job.project_id, startedAt: job.created_at.toISOString() };
}

export class ActivityFeed {
  private readonly channels = new Map<string, Channel>();
  private stopped = false;

  claim(job: Job): void {
    if (this.stopped) return;
    const channel = this.channel(jobRef(job));
    if (channel.lease && channel.lease.attempts >= job.attempts) return;
    if (channel.lease || channel.steps.length !== 1 || channel.steps[0].stage !== 'queue') this.reset(channel);
    this.setLease(channel, job, job.lease_until);
  }

  renew(job: Job, leaseUntil: Date): void {
    const channel = this.channels.get(job.id);
    if (channel?.lease?.token === job.lease_token) this.setLease(channel, job, leaseUntil);
  }

  publish(job: Job, item: WebActivity): void {
    const channel = this.channels.get(job.id);
    if (channel?.lease?.token !== job.lease_token) return;
    if (channel.lease.expires <= Date.now()) {
      this.release(job);
      return;
    }
    const title = cleanText(item?.title, 120);
    if (!title || !STAGES.has(item.stage)) return;
    const detail = cleanText(item.detail, 300);
    const updateKey = typeof item.updateKey === 'string' && /^[a-z0-9._:-]{1,64}$/i.test(item.updateKey) ? item.updateKey : undefined;
    const previousIndex = updateKey ? channel.steps.findIndex((step) => step.updateKey === updateKey) : -1;
    const previous = previousIndex < 0 ? channel.steps.at(-1) : channel.steps[previousIndex];
    if (previous && previous.stage === item.stage && previous.title === title && previous.detail === detail &&
        previous.updateKey === updateKey) return;
    channel.sequence++;
    if (previousIndex >= 0) {
      const { seq, at } = channel.steps[previousIndex];
      channel.steps[previousIndex] = { seq, at, stage: item.stage, title, detail, updateKey };
    } else {
      channel.steps.push({ seq: channel.sequence, at: new Date().toISOString(), stage: item.stage, title, detail, updateKey });
      if (channel.steps.length > MAX_STEPS) channel.steps.shift();
    }
    this.broadcast(channel);
  }

  watch(ref: ActivityRef, observer: Observer) {
    if (this.stopped) return undefined;
    const channel = this.channel(ref);
    channel.observers.add(observer);
    return {
      snapshot: () => snapshot(channel),
      detach: () => {
        channel.observers.delete(observer);
        this.dropUnowned(channel);
      },
    };
  }

  reconcile(turn: ActivityTurn): void {
    const channel = this.channels.get(turn.turnId);
    if (channel?.projectId !== turn.projectId) return;
    if (!turn.pending) {
      this.finish(turn);
    } else if (channel.lease && turn.attempts >= channel.lease.attempts && channel.lease.token !== turn.leaseToken) {
      this.expire(channel);
    }
  }

  finish(ref: ActivityRef): void {
    const channel = this.channels.get(ref.turnId);
    if (channel?.projectId !== ref.projectId) return;
    this.clearLease(channel);
    channel.steps.length = 0;
    this.channels.delete(ref.turnId);
    const observers = [...channel.observers];
    channel.observers.clear();
    for (const observer of observers) observer.done();
  }

  release(job: Job): void {
    const channel = this.channels.get(job.id);
    if (channel?.lease?.token === job.lease_token) this.expire(channel);
  }

  disconnectSession(hash: string): void {
    for (const channel of this.channels.values())
      for (const observer of channel.observers)
        if (observer.sessionHash === hash) observer.close();
  }

  shutdown(): void {
    this.stopped = true;
    for (const channel of this.channels.values()) {
      this.clearLease(channel);
      channel.steps.length = 0;
      for (const observer of channel.observers) observer.close();
    }
    this.channels.clear();
  }

  private channel(ref: ActivityRef): Channel {
    const existing = this.channels.get(ref.turnId);
    if (existing) {
      if (existing.projectId !== ref.projectId) throw new Error('Неверная область активности.');
      return existing;
    }
    const channel: Channel = {
      ...ref, sequence: 1, observers: new Set(),
      steps: [{ seq: 1, at: ref.startedAt, stage: 'queue', title: 'Задача принята' }],
    };
    this.channels.set(ref.turnId, channel);
    return channel;
  }

  private broadcast(channel: Channel): void {
    if (!channel.observers.size) return;
    const current = snapshot(channel);
    for (const observer of channel.observers) observer.activity(current);
  }

  private dropUnowned(channel: Channel): void {
    if (channel.lease || channel.observers.size || this.channels.get(channel.turnId) !== channel) return;
    channel.steps.length = 0;
    this.channels.delete(channel.turnId);
  }

  private reset(channel: Channel) {
    channel.steps = [{
      seq: ++channel.sequence, at: new Date().toISOString(), stage: 'queue', title: 'Ожидает повторного запуска',
    }];
    this.broadcast(channel);
  }

  private expire(channel: Channel): void {
    this.clearLease(channel);
    if (channel.observers.size) this.reset(channel);
    else this.dropUnowned(channel);
  }

  private clearLease(channel: Channel): void {
    if (!channel.lease) return;
    clearTimeout(channel.lease.timer);
    channel.lease = undefined;
  }

  private setLease(channel: Channel, job: Job, until: Date) {
    this.clearLease(channel);
    const expires = until.valueOf();
    const timer = setTimeout(() => this.release(job), Math.max(0, expires - Date.now())).unref();
    channel.lease = { token: job.lease_token, attempts: job.attempts, expires, timer };
  }
}
