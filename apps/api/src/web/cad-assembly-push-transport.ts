import { createECDH, ECDH } from 'node:crypto';
import { request } from 'node:https';
import webPush from 'web-push';

export type PushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushResult = { status: number; retryAfterMs?: number };
export type AssemblyPushOptions = {
  applicationServerKey: string;
  send: (subscription: PushSubscription, payload: string, ttlSeconds: number) => Promise<PushResult>;
  pollIntervalMs?: number;
};

const curve = 'prime256v1';
const encoding = 'aes128gcm';
const hourMillis = 60 * 60 * 1000;

function keyBytes(value: string, length: number) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : null;
}

function publicPoint(value: string) {
  const bytes = keyBytes(value, 65);
  if (!bytes || bytes[0] !== 4) return null;
  try {
    ECDH.convertKey(bytes, curve);
    return bytes;
  } catch {
    return null;
  }
}

export function validPushKeys({ p256dh, auth }: PushSubscription['keys']) {
  return Boolean(publicPoint(p256dh) && keyBytes(auth, 16));
}

export function pushEndpoint(value: string): URL | null {
  const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  if (value.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return null;
  if (url.hostname === 'fcm.googleapis.com' && /^\/(?:wp|fcm\/send)\/.+/u.test(url.pathname)) return url;
  if (url.hostname === 'updates.push.services.mozilla.com' && /^\/wpush\/v[12]\/.+/u.test(url.pathname)) return url;
  if (/^(?:[a-z0-9-]+\.)+push\.apple\.com$/u.test(url.hostname) && url.pathname.length > 1) return url;
  return null;
}

function validSubject(value: string) {
  if (value.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === 'mailto:') return /^[^@]+@[^@]+\.[^@]+$/u.test(url.pathname) && !url.search;
  return url.protocol === 'https:' && Boolean(url.hostname) && url.hostname !== 'localhost';
}

function retryAfter(value: string | undefined) {
  if (!value) return undefined;
  if (/^\d{1,8}$/u.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function postPush(url: URL, authorization: string, data: Buffer, ttlSeconds: number): Promise<PushResult> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: 'POST', servername: url.hostname, rejectUnauthorized: true,
      headers: {
        Authorization: authorization, 'Content-Encoding': encoding, 'Content-Length': data.length,
        'Content-Type': 'application/octet-stream', TTL: ttlSeconds, Urgency: 'normal', Topic: 'pero-assembly',
      },
    }, response => {
      resolve({ status: response.statusCode ?? 503, retryAfterMs: retryAfter(response.headers['retry-after']) });
      response.destroy();
    });
    const timeout = setTimeout(() => outgoing.destroy(new Error('Время отправки уведомления истекло.')), 5000).unref();
    outgoing.once('close', () => clearTimeout(timeout)).once('error', reject);
    outgoing.end(data);
  });
}

export function configureAssemblyPush(env: Record<string, string>): AssemblyPushOptions | undefined {
  const subject = env.BAZIS_WEB_PUSH_VAPID_SUBJECT?.trim();
  const applicationServerKey = env.BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  if (!subject && !applicationServerKey && !privateKey) return undefined;
  const failure = () => Error('Для уведомлений задайте действующие BAZIS_WEB_PUSH_VAPID_SUBJECT, BAZIS_WEB_PUSH_VAPID_PUBLIC_KEY и BAZIS_WEB_PUSH_VAPID_PRIVATE_KEY.');
  if (!subject || !applicationServerKey || !privateKey || !validSubject(subject)) throw failure();
  const publicBytes = publicPoint(applicationServerKey);
  const privateBytes = keyBytes(privateKey, 32);
  if (!publicBytes || !privateBytes) throw failure();
  const keyPair = createECDH(curve);
  try { keyPair.setPrivateKey(privateBytes); } catch { throw failure(); }
  if (!keyPair.getPublicKey().equals(publicBytes)) throw failure();

  const cache = new Map<string, { header: string; refreshAt: number }>();
  return {
    applicationServerKey,
    async send(subscription, payload, ttlSeconds) {
      const url = pushEndpoint(subscription.endpoint);
      if (!url || !validPushKeys(subscription.keys)) return { status: 400 };
      const now = Date.now();
      let signing = cache.get(url.origin);
      if (!signing || signing.refreshAt <= now) {
        const { Authorization: header } = webPush.getVapidHeaders(url.origin, subject, applicationServerKey, privateKey,
          encoding, Math.floor((now + 12 * hourMillis) / 1000));
        if (cache.size >= 256 && !signing) cache.delete(cache.keys().next().value!);
        signing = { header, refreshAt: now + 6 * hourMillis };
        cache.set(url.origin, signing);
      }
      const { cipherText } = webPush.encrypt(subscription.keys.p256dh, subscription.keys.auth, payload, encoding);
      return postPush(url, signing.header, cipherText, ttlSeconds);
    },
  };
}
