import type { FastifyReply } from 'fastify';
import { WebError } from './types.js';
import type { CadReviewWatchState } from './cad-review-store.js';

const heartbeatMs = 2_000;
const connectionLimit = 256;
type Listener = { ready: (state: CadReviewWatchState) => void; close: (revoked?: boolean) => void };
type ReviewChannel = {
  reviewId: string;
  embedId?: string;
  listeners: Set<Listener>;
  authorized: () => Promise<CadReviewWatchState | null>;
  checking: boolean;
  timer?: NodeJS.Timeout;
};

function frame(event: 'access' | 'revoked', data: Partial<CadReviewWatchState> = {}) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class CadReviewEvents {
  private readonly channels = new Map<string, ReviewChannel>();
  private connections = 0;
  private stopped = false;

  async stream(reply: FastifyReply, reviewId: string, authorized: () => Promise<CadReviewWatchState | null>, embedId?: string) {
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

    const channelKey = embedId === undefined ? reviewId : `embed:${embedId}:${reviewId}`;
    const channel = this.channels.get(channelKey) ?? this.openChannel(channelKey, reviewId, authorized, embedId);
    const listener: Listener = {
      ready: state => {
        if (!response.destroyed && !response.writableNeedDrain) response.write(frame('access', state));
      },
      close: (revoked = false) => {
        if (!channel.listeners.delete(listener)) return;
        this.connections--;
        if (!channel.listeners.size) {
          clearInterval(channel.timer);
          this.channels.delete(channelKey);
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

  private openChannel(key: string, reviewId: string, authorized: () => Promise<CadReviewWatchState | null>, embedId?: string) {
    const channel: ReviewChannel = { reviewId, embedId, authorized, listeners: new Set(), checking: false };
    channel.timer = setInterval(() => void this.check(channel), heartbeatMs).unref();
    this.channels.set(key, channel);
    return channel;
  }

  private async check(channel: ReviewChannel) {
    if (!channel.listeners.size || channel.checking) return;
    channel.checking = true;
    try {
      const state = await channel.authorized();
      for (const listener of channel.listeners) {
        if (state?.reviewId === channel.reviewId) listener.ready(state);
        else listener.close(state === null);
      }
    } catch {
      for (const listener of channel.listeners) listener.close();
    } finally {
      channel.checking = false;
    }
  }

  refresh(reviewId: string) {
    const channel = this.channels.get(reviewId);
    if (channel) void this.check(channel);
  }

  refreshPublication(reviewId: string) {
    for (const channel of this.channels.values()) {
      if (channel.reviewId === reviewId) void this.check(channel);
    }
  }

  revoke(reviewId: string) {
    this.revokeMatching(channel => channel.reviewId === reviewId);
  }

  revokeEmbed(embedId: string) {
    this.revokeMatching(channel => channel.embedId === embedId);
  }

  private revokeMatching(matches: (channel: ReviewChannel) => boolean) {
    for (const channel of this.channels.values()) {
      if (!matches(channel)) continue;
      for (const listener of channel.listeners) listener.close(true);
    }
  }

  shutdown() {
    this.stopped = true;
    for (const channel of this.channels.values()) {
      for (const listener of channel.listeners) listener.close();
    }
  }
}
