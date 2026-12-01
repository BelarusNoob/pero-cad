import type { FastifyReply } from 'fastify';
import { WebError } from './types.js';

const heartbeatMs = 2_000;
const connectionLimit = 256;
type Listener = { ready: () => void; close: (revoked?: boolean) => void };
type ReviewChannel = {
  listeners: Set<Listener>;
  authorized: () => Promise<boolean>;
  checking: boolean;
  timer?: NodeJS.Timeout;
};

function frame(event: 'access' | 'revoked') {
  return `event: ${event}\ndata: {}\n\n`;
}

export class CadReviewEvents {
  private readonly channels = new Map<string, ReviewChannel>();
  private connections = 0;
  private stopped = false;

  async stream(reply: FastifyReply, reviewId: string, authorized: () => Promise<boolean>) {
    if (this.stopped || this.connections >= connectionLimit) {
      throw new WebError(503, 'Подключение к обзору временно недоступно.');
    }
    const response = reply.raw;
    if (response.destroyed) return;
    reply.header('Content-Type', 'text/event-stream; charset=utf-8');
    reply.header('Cache-Control', 'private, no-store, no-transform');
    reply.header('X-Accel-Buffering', 'no');
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) response.setHeader(name, value);
    }
    response.writeHead(200);
    response.flushHeaders();

    const channel = this.channels.get(reviewId) ?? this.openChannel(reviewId, authorized);
    const listener: Listener = {
      ready: () => {
        if (!response.destroyed && !response.writableNeedDrain) response.write(frame('access'));
      },
      close: (revoked = false) => {
        if (!channel.listeners.delete(listener)) return;
        this.connections--;
        if (!channel.listeners.size) {
          clearInterval(channel.timer);
          this.channels.delete(reviewId);
        }
        if (!response.destroyed && !response.writableEnded) response.end(revoked ? frame('revoked') : undefined);
      },
    };
    channel.listeners.add(listener);
    this.connections++;
    response.once('close', () => listener.close());
    response.once('error', () => listener.close());

    // Проверяем токен снова после подписки, если отзыв прошёл одновременно с открытием.
    await this.check(channel);
  }

  private openChannel(id: string, authorized: () => Promise<boolean>) {
    const channel: ReviewChannel = { authorized, listeners: new Set(), checking: false };
    channel.timer = setInterval(() => void this.check(channel), heartbeatMs).unref();
    this.channels.set(id, channel);
    return channel;
  }

  private async check(channel: ReviewChannel) {
    if (!channel.listeners.size || channel.checking) return;
    channel.checking = true;
    try {
      const active = await channel.authorized();
      for (const listener of channel.listeners) {
        if (active) listener.ready();
        else listener.close(true);
      }
    } catch {
      for (const listener of channel.listeners) listener.close();
    } finally {
      channel.checking = false;
    }
  }

  revoke(reviewId: string) {
    for (const listener of this.channels.get(reviewId)?.listeners ?? []) listener.close(true);
  }

  shutdown() {
    this.stopped = true;
    for (const channel of this.channels.values()) {
      for (const listener of channel.listeners) listener.close();
    }
  }
}
