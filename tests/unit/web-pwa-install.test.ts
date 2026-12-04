import { afterEach, describe, expect, it, vi } from 'vitest';

type InstallChoice = { outcome: 'accepted' | 'dismissed' };

class WorkerState extends EventTarget {
  postMessage = vi.fn();
  constructor(public state: ServiceWorkerState) { super(); }
  move(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

function serviceWorkers() {
  const registration = Object.assign(new EventTarget(), {
    active: null as WorkerState | null,
    installing: null as WorkerState | null,
    waiting: null as WorkerState | null,
  });
  const workerReady = Promise.withResolvers<typeof registration>();
  const api = Object.assign(new EventTarget(), {
    register: vi.fn(async () => registration),
    controller: null as WorkerState | null,
    ready: workerReady.promise,
  });
  return { api, registration, workerReady };
}

function browser({ path = '/', secure = true, embedded = false, standalone = false, touch = 0, mode = false,
  userAgent = 'Mozilla/5.0 (Linux; Android 15)', readyState = 'complete' } = {}) {
  const worker = serviceWorkers();
  const media = Object.assign(new EventTarget(), { matches: mode });
  const page = Object.assign(new EventTarget(), {
    location: { pathname: path, reload: vi.fn() },
    navigator: { userAgent, platform: 'Linux', maxTouchPoints: touch, standalone, serviceWorker: worker.api },
    document: { readyState },
    isSecureContext: secure,
    matchMedia: vi.fn(() => media),
  });
  const win = Object.assign(page, { top: embedded ? {} : page });
  vi.stubGlobal('window', win);
  return { win, media, ...worker };
}

function installPrompt(prompt: () => Promise<void | InstallChoice>, userChoice: Promise<InstallChoice>) {
  return Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt, userChoice });
}

async function load(production = true) {
  vi.resetModules();
  vi.stubEnv('PROD', production);
  const module = await import('../../apps/web/src/pwa-install');
  module.bootstrapPwaInstall();
  return module;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Установка PERO CAD', () => {
  it('сохраняет событие, вызывает prompt внутри клика и ждёт appinstalled после согласия', async () => {
    const { win } = browser();
    const pwa = await load();
    const choice = Promise.withResolvers<InstallChoice>();
    const prompt = vi.fn(async () => {});
    const event = installPrompt(prompt, choice.promise);
    win.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ platform: 'android', installed: false, canPrompt: true });

    const confirmation = pwa.requestPwaInstall();
    expect(prompt).toHaveBeenCalledOnce();
    expect(pwa.getPwaInstallSnapshot().canPrompt).toBe(false);
    await expect(pwa.requestPwaInstall()).resolves.toBe('unavailable');
    choice.resolve({ outcome: 'accepted' });
    await expect(confirmation).resolves.toBe('accepted');
    expect(pwa.getPwaInstallSnapshot().installed).toBe(false);
    win.dispatchEvent(new Event('appinstalled'));
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ installed: true, canPrompt: false });
  });

  it('снимает отложенное приглашение после отказа и безопасно принимает новое событие', async () => {
    const { win } = browser();
    const pwa = await load();
    const declined: InstallChoice = { outcome: 'dismissed' };
    const chooser = vi.fn(async () => declined);
    const event = installPrompt(chooser, Promise.resolve(declined));
    win.dispatchEvent(event);
    await expect(pwa.requestPwaInstall()).resolves.toBe('dismissed');
    win.dispatchEvent(event);
    await expect(pwa.requestPwaInstall()).resolves.toBe('unavailable');
    expect(chooser).toHaveBeenCalledOnce();

    win.dispatchEvent(installPrompt(() => { throw new Error('В приглашении отказано'); }, Promise.resolve(declined)));
    await expect(pwa.requestPwaInstall()).resolves.toBe('unavailable');
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ installed: false, canPrompt: false });
  });

  it('определяет iPad с десктопным User-Agent и установку Safari через navigator.standalone', async () => {
    browser({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15', touch: 5, standalone: true });
    const pwa = await load();
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ platform: 'ios', installed: true, canPrompt: false });
  });

  it('учитывает отдельное окно десктопного приложения и обновляет состояние display-mode', async () => {
    const { media } = browser({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    const pwa = await load();
    expect(pwa.getPwaInstallSnapshot().platform).toBe('desktop');
    expect(pwa.getPwaInstallSnapshot().installed).toBe(false);
    media.matches = true;
    media.dispatchEvent(new Event('change'));
    expect(pwa.getPwaInstallSnapshot().installed).toBe(true);
    expect(pwa.getPwaInstallSnapshot()).toBe(pwa.getPwaInstallSnapshot());
  });
});

describe('Подготовка офлайн-оболочки', () => {
  it('после загрузки регистрирует корневой SW и отслеживает готовую оболочку и ожидающее обновление', async () => {
    const { win, api, registration, workerReady } = browser({ readyState: 'loading' });
    const pwa = await load();
    expect(api.register).not.toHaveBeenCalled();
    const first = new WorkerState('installing');
    registration.installing = first;
    win.dispatchEvent(new Event('load'));
    pwa.bootstrapPwaInstall();
    win.dispatchEvent(new Event('load'));
    expect(api.register).toHaveBeenCalledExactlyOnceWith('/sw.js', { scope: '/', updateViaCache: 'none' });
    await vi.waitFor(() => expect(pwa.getPwaInstallSnapshot().worker).toBe('registering'));

    registration.installing = null;
    registration.active = first;
    first.move('activated');
    workerReady.resolve(registration);
    await vi.waitFor(() => expect(pwa.getPwaInstallSnapshot()).toMatchObject({ worker: 'ready', updateReady: false }));
    expect(first.postMessage).not.toHaveBeenCalled();
    api.controller = first;
    api.dispatchEvent(new Event('controllerchange'));
    api.dispatchEvent(new Event('controllerchange'));
    expect(first.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'warm-brand-fonts' });

    const update = new WorkerState('installing');
    registration.installing = update;
    registration.dispatchEvent(new Event('updatefound'));
    registration.installing = null;
    registration.waiting = update;
    update.move('installed');
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ updateReady: true, worker: 'ready' });
    expect(update.postMessage).not.toHaveBeenCalled();
    expect(win.location.reload).not.toHaveBeenCalled();

    registration.waiting = null;
    registration.active = update;
    api.controller = update;
    update.move('activated');
    api.dispatchEvent(new Event('controllerchange'));
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ updateReady: false, worker: 'ready' });
    expect(update.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'warm-brand-fonts' });
  });

  it('отмечает сбой регистрации и ошибку первой установки оболочки', async () => {
    const first = browser();
    first.api.register.mockRejectedValueOnce(new Error('Файл недоступен'));
    let pwa = await load();
    await vi.waitFor(() => expect(pwa.getPwaInstallSnapshot().worker).toBe('error'));

    const second = browser();
    const worker = new WorkerState('installing');
    second.registration.installing = worker;
    pwa = await load();
    await Promise.resolve();
    second.registration.installing = null;
    worker.move('redundant');
    expect(pwa.getPwaInstallSnapshot().worker).toBe('error');
  });

  it('продолжает запуск приложения при запрете доступа к Service Worker', async () => {
    const { win } = browser();
    Object.defineProperty(win.navigator, 'serviceWorker', {
      get() { throw new DOMException('Доступ запрещён', 'SecurityError'); },
    });
    const pwa = await load();
    expect(pwa.getPwaInstallSnapshot()).toMatchObject({ platform: 'android', worker: 'error' });
  });

  it.each([
    ['встраивание', { path: '/api/web/embed' }, true],
    ['вложенная корневая страница', { embedded: true }, true],
    ['небезопасный контекст', { secure: false }, true],
    ['режим Vite dev', {}, false],
  ])('не регистрирует воркер в режиме «%s»', async (_label, settings, production) => {
    const { api, win } = browser(settings);
    const pwa = await load(production);
    win.dispatchEvent(new Event('load'));
    expect(api.register).not.toHaveBeenCalled();
    expect(pwa.getPwaInstallSnapshot().worker).toBe('unavailable');
  });
});
