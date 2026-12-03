import { ApiError, json, request } from './api';

const configPath = '/assembly/push/config';
const subscriptionsPath = '/assembly/push/subscriptions';
const bindingKey = 'pero-assembly-push-device';
const policy = { redirect: 'error', mode: 'same-origin', cache: 'no-store' } as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

type Binding = { accountKey: string; id: string };

function readBinding(): Binding | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(bindingKey) ?? 'null') as Partial<Binding> | null;
    if (stored && typeof stored.accountKey === 'string' && typeof stored.id === 'string' && uuid.test(stored.id)) {
      return { accountKey: stored.accountKey, id: stored.id };
    }
  } catch { /* Хранилище недоступно, нужна новая подписка. */ }
}

export function readAssemblyPushBinding(accountKey: string) {
  const stored = readBinding();
  return stored?.accountKey === accountKey ? stored.id : undefined;
}

export function forgetAssemblyPushBinding(accountKey: string) {
  try { if (readAssemblyPushBinding(accountKey)) localStorage.removeItem(bindingKey); }
  catch { /* Завершение серверной сессии проверяет доступ независимо. */ }
}

function vapidKey(value: string): ArrayBuffer {
  if (!/^[\w-]{87}$/u.test(value)) throw new Error('Сервис вернул неверный ключ уведомлений.');
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('Сервис вернул неверный ключ уведомлений.');
  return bytes.buffer;
}

export async function readAssemblyPushConfig(signal: AbortSignal) {
  const config = await request<{ enabled: boolean; applicationServerKey?: string }>(configPath, { ...policy, signal });
  if (config.enabled !== true) return;
  if (typeof config.applicationServerKey !== 'string') throw new Error('Сервис не предоставил ключ уведомлений.');
  vapidKey(config.applicationServerKey);
  return config.applicationServerKey;
}

export async function activeAssemblyPushBinding(accountKey: string, signal: AbortSignal) {
  const id = readAssemblyPushBinding(accountKey);
  if (!id) return false;
  try {
    const device = await request<{ id: string }>(subscriptionsPath + '/' + encodeURIComponent(id), { ...policy, signal });
    return device.id === id && readAssemblyPushBinding(accountKey) === id;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    if (!signal.aborted && readAssemblyPushBinding(accountKey) === id) forgetAssemblyPushBinding(accountKey);
    return false;
  }
}

function sameApplicationKey(subscription: PushSubscription, key: ArrayBuffer) {
  const actual = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0));
  const expected = new Uint8Array(key);
  return actual.length === expected.length && expected.every((byte, index) => byte === actual[index]);
}

async function removeSubscription(id: string, signal?: AbortSignal) {
  const response = await fetch('/api/web' + subscriptionsPath + '/' + encodeURIComponent(id), { ...policy, method: 'DELETE', signal });
  if (!response.ok && response.status !== 404) throw new ApiError(response.status, 'Не удалось отключить уведомления.');
}

export async function enableAssemblyPush(accountKey: string, registration: ServiceWorkerRegistration, key: string, signal: AbortSignal,
  existing?: PushSubscription | null) {
  signal.throwIfAborted();
  const applicationServerKey = vapidKey(key);
  if (Notification.permission === 'denied') throw new Error('Уведомления отключены в настройках устройства.');
  if (existing && !sameApplicationKey(existing, applicationServerKey)) {
    await existing.unsubscribe();
    throw new Error('Ключ уведомлений обновился. Нажмите «Включить уведомления» ещё раз.');
  }
  // Запрос разрешения входит в subscribe. Он должен начаться сразу после нажатия кнопки.
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  let id: string | undefined;
  try {
    signal.throwIfAborted();
    const receipt = await request<{ id: string }>(subscriptionsPath, { ...policy, ...json(subscription.toJSON()), signal });
    if (typeof receipt.id !== 'string' || !uuid.test(receipt.id)) throw new Error('Сервис не подтвердил подписку.');
    id = receipt.id;
    signal.throwIfAborted();
    localStorage.setItem(bindingKey, JSON.stringify({ accountKey, id } satisfies Binding));
    return id;
  } catch (error) {
    if (id) void removeSubscription(id).catch(() => undefined);
    if (!existing) void subscription.unsubscribe().catch(() => undefined);
    throw error;
  }
}

export async function disableAssemblyPush(accountKey: string, registration: ServiceWorkerRegistration, signal: AbortSignal) {
  const id = readAssemblyPushBinding(accountKey);
  if (!id) return;
  await removeSubscription(id, signal);
  signal.throwIfAborted();
  if (readAssemblyPushBinding(accountKey) !== id) return;
  forgetAssemblyPushBinding(accountKey);
  const subscription = await registration.pushManager.getSubscription().catch(() => null);
  if (!readBinding()) await subscription?.unsubscribe().catch(() => false);
}
