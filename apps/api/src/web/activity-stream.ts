import type { FastifyReply } from 'fastify';
import type { ActivityFeed, ActivitySnapshot, ActivityTurn } from './activity.js';

const CHECK_INTERVAL = 4_000;
const HEARTBEAT_INTERVAL = 15_000;

function frame(event: 'activity' | 'done', data: object) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function streamActivity(
  reply: FastifyReply,
  feed: ActivityFeed,
  initial: ActivityTurn,
  checkTurn: () => Promise<ActivityTurn | null>,
  sessionHash?: string,
  sessionExpiry?: number,
) {
  const response = reply.raw;
  if (response.destroyed) return;
  reply.header('Content-Type', 'text/event-stream; charset=utf-8');
  reply.header('Cache-Control', 'private, no-cache, no-store, no-transform');
  reply.header('X-Accel-Buffering', 'no');
  reply.hijack();
  for (const [name, value] of Object.entries(reply.getHeaders()))
    if (value !== undefined) response.setHeader(name, value);
  response.writeHead(200);
  response.flushHeaders();
  if (!initial.pending) {
    response.end(frame('done', { turnId: initial.turnId }));
    return;
  }

  let closed = false;
  let ready = false;
  let checking = false;
  let lastSequence = 0;
  let lastWrite = Date.now();
  let pending: ActivitySnapshot | undefined;
  let timer: NodeJS.Timeout | undefined;
  let subscription: ReturnType<ActivityFeed['watch']>;
  const expired = () => sessionExpiry !== undefined && sessionExpiry <= Date.now();

  function close(complete = false) {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    pending = undefined;
    subscription?.detach();
    if (!response.destroyed && !response.writableEnded) {
      response.end(complete && !expired() ? frame('done', { turnId: initial.turnId }) : undefined);
    }
  }

  function send(snapshot: ActivitySnapshot) {
    if (closed || !ready || snapshot.sequence <= lastSequence) return;
    if (expired() || response.destroyed) {
      close();
      return;
    }
    // Coalesce buffered events for a slow client. Each event contains its full current snapshot.
    if (response.writableNeedDrain) {
      pending = snapshot;
      return;
    }
    pending = undefined;
    lastSequence = snapshot.sequence;
    lastWrite = Date.now();
    response.write(frame('activity', snapshot));
  }

  response.once('close', () => close());
  response.once('error', () => close());
  response.on('drain', () => {
    if (pending) send(pending);
  });

  subscription = feed.watch(initial, {
    sessionHash, activity: send, done: () => close(true), close: () => close(),
  });
  if (!subscription) return close();

  async function refresh() {
    if (closed || checking) return;
    if (expired() || response.destroyed) return close();
    checking = true;
    try {
      const turn = await checkTurn();
      if (closed) return;
      if (!turn) return close();
      feed.reconcile(turn);
      if (!turn.pending) return close(true);
      ready = true;
      const current = subscription?.snapshot();
      if (current) send(current);
      if (!closed && !response.writableNeedDrain && Date.now() - lastWrite >= HEARTBEAT_INTERVAL) {
        lastWrite = Date.now();
        response.write(': keep-alive\n\n');
      }
    } catch {
      // Reconnection must reauthenticate and recover the current snapshot.
      close();
    } finally {
      checking = false;
    }
  }

  // A task can be committed between the first database read and registration.
  // The second read runs with the listener already attached and before any snapshot is sent.
  await refresh();
  if (!closed) timer = setInterval(() => void refresh(), CHECK_INTERVAL).unref();
}
