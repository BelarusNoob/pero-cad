import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import webPush from 'web-push';
import { configureAssemblyPush, type PushSubscription } from '../../apps/api/src/web/cad-assembly-push-transport.js';

const stub = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ request: stub.request }));

function vapidEnv() {
  const { publicKey, privateKey } = webPush.generateVAPIDKeys();
  return {
    BAZIS_WEB_PUSH_VAPID_SUBJECT: 'mailto:push@example.test',
    BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY: publicKey,
    BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY: privateKey,
  };
}

describe('защищённая доставка уведомлений сборщика', () => {
  const delivered: { url: URL; options: RequestOptions; body: Buffer }[] = [];
  let status: number;

  beforeEach(() => {
    delivered.length = 0;
    status = 201;
    stub.request.mockReset();
    stub.request.mockImplementation((url: URL, options: RequestOptions, receive: (response: {
      statusCode: number; headers: Record<string, string>; destroy(): void;
    }) => void) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        end(body: Buffer) {
          delivered.push({ url, options, body });
          queueMicrotask(() => receive({ statusCode: status,
            headers: { location: 'https://private.example.test/next', 'retry-after': '90' },
            destroy: () => { request.emit('close'); } }));
        },
        destroy(error: Error) { request.emit('error', error); request.emit('close'); },
      });
    });
  });

  it('включает только полный набор VAPID с согласованной парой ключей', () => {
    expect(configureAssemblyPush({})).toBeUndefined();
    expect(() => configureAssemblyPush({ BAZIS_WEB_PUSH_VAPID_SUBJECT: 'mailto:push@example.test' })).toThrow(/VAPID/u);
    const env = vapidEnv();
    expect(configureAssemblyPush(env)?.applicationServerKey).toBe(env.BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY);
    const wrong = { ...env, BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY: vapidEnv().BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY };
    expect(() => configureAssemblyPush(wrong)).toThrow(/VAPID/u);
  });

  it('переиспользует подпись VAPID по origin, отдельно шифрует каждое уведомление и не переходит по редиректу', async () => {
    const pick = configureAssemblyPush(vapidEnv())!;
    const sub: PushSubscription = {
      endpoint: 'https://web.push.apple.com/first',
      keys: { p256dh: webPush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
    };
    const payload = JSON.stringify({ type: 'assembly-assignment' });
    status = 302;
    expect(await pick.send(sub, payload, 30)).toEqual({ status: 302, retryAfterMs: 90_000 });
    expect(delivered).toHaveLength(1);
    status = 201;
    await pick.send({ ...sub, endpoint: 'https://web.push.apple.com/second' }, payload, 30);
    await pick.send({ ...sub, endpoint: 'https://fcm.googleapis.com/wp/third' }, payload, 30);
    expect(await pick.send({ ...sub, endpoint: 'https://web.push.apple.com.example.test/not-allowed' }, payload, 30)).toEqual({ status: 400 });
    expect(delivered).toHaveLength(3);
    const authorization = delivered.map(({ options }) => {
      const headers = options.headers as Record<string, string | number>;
      return String(headers.Authorization);
    });
    expect(authorization[0]).toBe(authorization[1]);
    expect(authorization[0]).not.toBe(authorization[2]);
    const token = /\bt=([^,]+)/u.exec(authorization[0])![1];
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { aud: string; exp: number };
    expect(claims.aud).toBe('https://web.push.apple.com');
    expect(claims.exp * 1000 - Date.now()).toBeGreaterThan(60 * 60 * 1000);
    expect(delivered[0].options).toMatchObject({ method: 'POST', servername: 'web.push.apple.com', rejectUnauthorized: true,
      headers: { TTL: 30, 'Content-Encoding': 'aes128gcm' } });
    expect(delivered[0].body.equals(delivered[1].body)).toBe(false);
    expect(delivered[0].body.includes(payload)).toBe(false);
  });
});
