import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeAssemblyPushBinding, disableAssemblyPush, enableAssemblyPush, readAssemblyPushBinding, readAssemblyPushConfig } from '../../apps/web/src/pwa-assembly-push.js';

const accountKey = 'a'.repeat(64);
const otherAccount = 'b'.repeat(64);
const deviceId = 'c2022ebe-7a95-45ac-8774-cb4bcf4cba94';
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 13)]).toString('base64url');
const options = { endpoint: 'https://fcm.googleapis.com/wp/mock', expirationTime: null, keys: { p256dh: 'public', auth: 'client-key' } };

function device() {
  const unsubscribe = vi.fn().mockResolvedValue(true);
  const subscription = { toJSON: () => options, unsubscribe };
  const registration = { pushManager: { subscribe: vi.fn().mockResolvedValue(subscription), getSubscription: vi.fn().mockResolvedValue(null) } };
  const store = new Map<string, string>();
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key) };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('Notification', { permission: 'default' });
  return { registration: registration as unknown as ServiceWorkerRegistration, subscription, unsubscribe };
}

afterEach(() => vi.unstubAllGlobals());

describe('уведомления PWA сборщика', () => {
  it('подписывает устройство только после разрешения и сохраняет подтверждение для текущего участника', async () => {
    const sdk = device();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ enabled: true, applicationServerKey: publicKey }))
      .mockResolvedValueOnce(Response.json({ id: deviceId }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    expect(await readAssemblyPushConfig(signal)).toEqual(publicKey);
    const enabling = enableAssemblyPush(accountKey, sdk.registration, publicKey, signal);
    expect(sdk.registration.pushManager.subscribe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userVisibleOnly: true }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await enabling).toEqual(deviceId);
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/web/assembly/push/subscriptions',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(options) }));
    expect(readAssemblyPushBinding(accountKey)).toEqual(deviceId);
    expect(readAssemblyPushBinding(otherAccount)).toBeUndefined();
  });

  it('после отказа браузера не открывает сетевую подписку', async () => {
    const sdk = device();
    vi.stubGlobal('Notification', { permission: 'denied' });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await expect(enableAssemblyPush(accountKey, sdk.registration, publicKey, signal)).rejects.toThrow();
    expect(sdk.registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('отключает подтверждённую подписку и сохраняет её при ошибке сервиса', async () => {
    const sdk = device();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: deviceId }))
      .mockResolvedValueOnce(Response.json({ error: 'Сбой' }, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await enableAssemblyPush(accountKey, sdk.registration, publicKey, signal);
    vi.mocked(sdk.registration.pushManager.getSubscription).mockResolvedValue(sdk.subscription as unknown as PushSubscription);
    await expect(disableAssemblyPush(accountKey, sdk.registration, signal)).rejects.toHaveProperty('status', 503);
    expect(readAssemblyPushBinding(accountKey)).toEqual(deviceId);
    await disableAssemblyPush(accountKey, sdk.registration, signal);
    expect(fetch).toHaveBeenLastCalledWith(`/api/web/assembly/push/subscriptions/${deviceId}`, expect.objectContaining({ method: 'DELETE' }));
    expect(sdk.unsubscribe).toHaveBeenCalledOnce();
    expect(readAssemblyPushBinding(accountKey)).toBeUndefined();
  });

  it('после нового входа запрашивает серверное подтверждение и убирает устаревшую подписку', async () => {
    const sdk = device();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: deviceId })).mockResolvedValueOnce(Response.json({ id: deviceId }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await enableAssemblyPush(accountKey, sdk.registration, publicKey, signal);
    expect(await activeAssemblyPushBinding(accountKey, signal)).toBe(true);
    expect(await activeAssemblyPushBinding(accountKey, signal)).toBe(false);
    expect(readAssemblyPushBinding(accountKey)).toBeUndefined();
  });
});
