import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { buildPwaShell, publicShellAssets } from '../../apps/web/pwa/build-shell.mjs';

const origin = 'https://cad.example.test';
const ownPrefix = 'pero-cad-shell-';
const main = 'assets/index-Abcd1234.js';
const css = 'assets/index-Efgh4321.css';
const scanner = 'assets/label-reader-worker-K3vhQbWn.js';
const ar = 'assets/ar-platform-Mu4TP0Gg.js';
const font = 'assets/font-Bw6N1wpS.woff2';

const rawWorker = () => readFile(new URL('../../apps/web/pwa/shell-worker.js', import.meta.url), 'utf8');

async function fixture(title = 'Первый выпуск', workerTail = '') {
  const bundle = {
    'index.html': { type: 'asset' as const, source: `<!doctype html><title>${title}</title>` },
    [main]: { type: 'chunk' as const, code: 'console.log("app")' },
    [css]: { type: 'asset' as const, source: '.root{color:inherit}' },
    [scanner]: { type: 'asset' as const, source: 'self.onmessage = () => undefined' },
    [ar]: { type: 'chunk' as const, code: 'export const start = () => true' },
    [font]: { type: 'asset' as const, source: Uint8Array.of(1, 5, 6, 9) },
    'assets/catalog-JT431ABC.glb': { type: 'asset' as const, source: 'NOT A SHELL ASSET' },
    'assets/map.txt': { type: 'asset' as const, source: 'NOT A SHELL ASSET' },
  };
  const publicFiles = new Map(publicShellAssets.map(name => [name, Buffer.from(name)]));
  const assets = new Map([...publicFiles].map(([name, value]): [string, Uint8Array] => ['/' + name, value]));
  for (const [file, output] of Object.entries(bundle)) {
    const url = file === 'index.html' ? '/' : '/' + file;
    assets.set(url, Buffer.from(output.type === 'chunk' ? output.code : output.source));
  }
  const source = (await rawWorker()) + workerTail;
  return { bundle, publicFiles, source, assets, ...buildPwaShell(source, publicFiles, bundle) };
}

class MemoryCache {
  entries = new Map<string, Response>();
  constructor(private readonly request: (request: Request) => Promise<Response>) {}
  async addAll(requests: Request[]) {
    const rows = await Promise.all(requests.map(async request => [request.url, await this.request(request)] as const));
    for (const [url, response] of rows) this.entries.set(url, response);
  }
  async keys() { return [...this.entries.keys()].map(url => new Request(url)); }
  async match(request: Request | string) {
    const url = typeof request === 'string' ? new URL(request, origin).href : request.url;
    return this.entries.get(url)?.clone();
  }
}

function runtime(assets: Map<string, Uint8Array>) {
  const created = new Map<string, MemoryCache>();
  const preload = vi.fn(async (request: Request) => {
    const body = assets.get(new URL(request.url).pathname);
    if (!body) throw new Error('Не удалось получить ресурс оболочки.');
    const integrity = 'sha256-' + createHash('sha256').update(body).digest('base64');
    if (request.integrity !== integrity) throw new Error('Ресурс принадлежит другой сборке.');
    return new Response(Uint8Array.from(body));
  });
  const network = vi.fn(async () => new Response('network'));
  const caches = {
    has: async (name: string) => created.has(name),
    keys: async () => [...created.keys()],
    open: async (name: string) => {
      let cache = created.get(name);
      if (!cache) { cache = new MemoryCache(preload); created.set(name, cache); }
      return cache;
    },
    delete: async (name: string) => created.delete(name),
  };
  return { caches, created, preload, network };
}

function installedWorker(code: string, environment: ReturnType<typeof runtime>, windows: { url: string; focus: () => void; postMessage: (data: unknown) => void }[] = []) {
  const events = new Map<string, (event: unknown) => void>();
  const claim = vi.fn(async () => undefined), skipWaiting = vi.fn(async () => undefined);
  const showNotification = vi.fn(), openWindow = vi.fn();
  runInNewContext(code, {
    URL, Request, Response, Headers, Set, caches: environment.caches, fetch: environment.network,
    self: { location: new URL(origin + '/sw.js'), clients: { claim, openWindow, matchAll: async () => windows }, skipWaiting,
      registration: { showNotification },
      addEventListener: (type: string, handler: (event: unknown) => void) => events.set(type, handler) },
  });
  function run(type: 'install' | 'activate' | 'push' | 'notificationclick', value?: object): Promise<void> {
    let task: Promise<void> | undefined;
    events.get(type)?.({ ...value, waitUntil: (promise: Promise<void>) => { task = promise; } });
    return task!;
  }
  function read(path: string, options: { mode?: string; destination?: string; method?: string; headers?: HeadersInit } = {}) {
    const request = { url: new URL(path, origin).href, mode: options.mode ?? 'cors', destination: options.destination ?? '',
      method: options.method ?? 'GET', headers: new Headers(options.headers) };
    let response: Promise<Response> | undefined;
    events.get('fetch')!({ request, respondWith: (promise: Promise<Response>) => { response = promise; } });
    return response;
  }
  return { run, read, claim, skipWaiting, showNotification, openWindow };
}

describe('версионная офлайн-оболочка PERO', () => {
  it('показывает общее уведомление и передаёт открытой вкладке только тип события', async () => {
    const app = { url: origin + '/?assignment=abc', focus: vi.fn(), postMessage: vi.fn() };
    const external = { url: 'https://other.invalid/', focus: vi.fn(), postMessage: vi.fn() };
    const shell = await fixture();
    const worker = installedWorker(shell.code, runtime(shell.assets), [external, app]);
    await worker.run('push', { data: { json: () => ({ type: 'assembly-assignment', project: 'Скрытый заказ' }) } });
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith('PERO CAD', expect.objectContaining({ body: 'Назначения обновились.' }));
    expect(JSON.stringify(worker.showNotification.mock.calls)).not.toContain('Скрытый заказ');
    expect(app.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'assembly-assignment' });
    expect(external.postMessage).not.toHaveBeenCalled();
  });

  it('клик открывает своё рабочее место или фокусирует существующее окно', async () => {
    const shell = await fixture();
    const app = { url: origin + '/?assignment=abc', focus: vi.fn(), postMessage: vi.fn() };
    const notification = { close: vi.fn(), tag: 'pero-assembly-assignment', data: { url: 'https://other.invalid/' } };
    const open = installedWorker(shell.code, runtime(shell.assets), [app]);
    await open.run('notificationclick', { notification });
    expect(notification.close).toHaveBeenCalledOnce();
    expect(app.focus).toHaveBeenCalledOnce();
    expect(open.openWindow).not.toHaveBeenCalled();
    const closed = installedWorker(shell.code, runtime(shell.assets));
    await closed.run('notificationclick', { notification });
    expect(closed.openWindow).toHaveBeenCalledExactlyOnceWith(origin + '/');
  });

  it('выводит только точные публичные пути и реальные хешированные chunks и шрифты', async () => {
    const shell = await fixture();
    expect(shell.files.map(file => file.path)).toEqual([
      '/', ...publicShellAssets.map(name => '/' + name), ...[main, css, scanner, ar, font].map(name => '/' + name),
    ].sort());
    expect(shell.files.every(file => /^sha256-[a-zA-Z0-9+/]{43}=$/u.test(file.integrity))).toBe(true);
    expect(shell.code).not.toContain('catalog-JT431ABC.glb');
    expect(shell.code).not.toContain('/api/');
    expect(shell.code).toContain(shell.revision);
    expect(shell.revision).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('привязывает ревизию к байтам index, SW, публичным файлам и lazy-ресурсам независимо от порядка', async () => {
    const base = await fixture();
    const reordered = Object.fromEntries(Object.entries(base.bundle).reverse());
    expect(buildPwaShell(base.source, base.publicFiles, reordered).revision).toBe(base.revision);
    expect((await fixture('Другой выпуск')).revision).not.toBe(base.revision);
    expect((await fixture('Первый выпуск', '\n// другой worker')).revision).not.toBe(base.revision);
    expect(buildPwaShell(base.source, base.publicFiles, {
      ...base.bundle, [scanner]: { type: 'asset', source: 'self.onmessage = () => 1' },
    }).revision).not.toBe(base.revision);
    const nextPublic = new Map(base.publicFiles);
    nextPublic.set('manifest.webmanifest', Buffer.from('new manifest'));
    expect(buildPwaShell(base.source, nextPublic, base.bundle).revision).not.toBe(base.revision);
  });

  it('атомарно заполняет только новую оболочку и сохраняет старую при недоступном или несовпадающем файле', async () => {
    const releaseOne = await fixture(), releaseTwo = await fixture('Следующий выпуск');
    const environment = runtime(releaseOne.assets);
    const old = installedWorker(releaseOne.code, environment);
    await old.run('install');
    await old.run('activate');
    const oldCache = ownPrefix + releaseOne.revision;
    expect(environment.created.get(oldCache)?.entries.size).toBe(releaseOne.files.length);
    const future = installedWorker(releaseTwo.code, environment);
    await expect(future.run('install')).rejects.toThrow(/другой сборке/iu);
    expect(environment.created.has(oldCache)).toBe(true);
    expect(environment.created.has(ownPrefix + releaseTwo.revision)).toBe(false);
    releaseOne.assets.set('/', releaseTwo.assets.get('/')!);
    releaseOne.assets.delete('/' + css);
    await expect(future.run('install')).rejects.toThrow(/не удалось получить ресурс/iu);
    expect(environment.created.has(oldCache)).toBe(true);
    expect(environment.created.has(ownPrefix + releaseTwo.revision)).toBe(false);
    expect(await (await old.read('/?review=unchanged', { mode: 'navigate', destination: 'document' }))?.text()).toContain('Первый выпуск');
    expect(future.skipWaiting).not.toHaveBeenCalled();
    for (const [request] of environment.preload.mock.calls) {
      expect(request.credentials).toBe('omit');
      expect(request.redirect).toBe('error');
      expect(request.mode).toBe('same-origin');
      expect(request.integrity).toMatch(/^sha256-/u);
    }
  });

  it('оставляет ожидающее обновление до штатной активации и очищает только старые собственные кэши', async () => {
    const old = await fixture(), current = await fixture('Активный выпуск');
    const environment = runtime(current.assets);
    await environment.caches.open(ownPrefix + old.revision);
    await environment.caches.open('pero-private-drafts-1');
    await environment.caches.open('pero-cad-shell-from-another-cache');
    const worker = installedWorker(current.code, environment);
    await worker.run('install');
    expect(environment.created.has(ownPrefix + old.revision)).toBe(true);
    expect(worker.skipWaiting).not.toHaveBeenCalled();
    expect(worker.claim).not.toHaveBeenCalled();
    await worker.run('activate');
    expect(await environment.caches.keys()).toEqual([
      'pero-private-drafts-1', 'pero-cad-shell-from-another-cache', ownPrefix + current.revision,
    ]);
    expect(worker.claim).toHaveBeenCalledOnce();
  });

  it('выдаёт тот же готовый офлайн-интерфейс для корня с query/hash и игнорирует API, iframe и динамические ключи', async () => {
    const release = await fixture();
    const environment = runtime(release.assets);
    const worker = installedWorker(release.code, environment);
    await worker.run('install');
    await worker.run('activate');
    expect(await (await worker.read('/?label=p.demo&other=x#section', { mode: 'navigate', destination: 'document' }))?.text())
      .toContain('Первый выпуск');
    expect(await (await worker.read('/' + scanner, { destination: 'worker' }))?.text()).toContain('self.onmessage');
    expect(await (await worker.read('/' + ar, { destination: 'script' }))?.text()).toContain('export const start');
    for (const [path, options] of [
      ['/api/web/cad/private', {}], ['/api/web/embed', { mode: 'navigate', destination: 'iframe' }],
      ['/?embed=1', { mode: 'navigate', destination: 'iframe' }], ['/elsewhere', { mode: 'navigate', destination: 'document' }],
      ['https://outside.test/' + main, { destination: 'script' }],
      ['/' + main + '?access=token', { destination: 'script' }], ['/' + main, { method: 'POST' }],
      ['/' + main, { headers: { Authorization: 'Bearer value' } }], ['/' + main, { headers: { Range: 'bytes=0-8' } }],
      ['/assets/user-data.glb', {}], ['/assets/unknown-abcd1234.js', {}], ['/', { destination: '' }],
    ] as const) expect(worker.read(path, options)).toBeUndefined();
    expect(environment.network).not.toHaveBeenCalled();
    expect(environment.created.get(ownPrefix + release.revision)?.entries.size).toBe(release.files.length);
  });

  it('при неполном кэше не захватывает вкладки, не удаляет старый выпуск и получает корень по сети', async () => {
    const old = await fixture(), current = await fixture('Следующий выпуск');
    const environment = runtime(current.assets);
    await environment.caches.open(ownPrefix + old.revision);
    const worker = installedWorker(current.code, environment);
    await worker.run('install');
    const cache = environment.created.get(ownPrefix + current.revision)!;
    cache.entries.delete(origin + '/' + main);
    await worker.run('activate');
    expect(worker.claim).not.toHaveBeenCalled();
    expect(environment.created.has(ownPrefix + old.revision)).toBe(true);
    expect(await (await worker.read('/?order=1#entry', { mode: 'navigate', destination: 'document' }))?.text()).toBe('network');
    expect(environment.network).toHaveBeenCalledOnce();
    expect(cache.entries.has(origin + '/?order=1#entry')).toBe(false);
  });
});
