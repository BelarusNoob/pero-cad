import { useSyncExternalStore } from 'react';

export type PwaInstallSnapshot = Readonly<{
  platform: 'ios' | 'android' | 'desktop' | 'other';
  installed: boolean;
  canPrompt: boolean;
  updateReady: boolean;
  worker: 'unavailable' | 'registering' | 'ready' | 'error';
}>;

type InstallResult = 'accepted' | 'dismissed' | 'unavailable';
type InstallChoice = { outcome: 'accepted' | 'dismissed' };
type InstallPrompt = Event & {
  prompt: () => Promise<InstallChoice | void>;
  userChoice?: Promise<InstallChoice>;
};
type StandaloneNavigator = Navigator & { standalone?: boolean };

const initialSnapshot: PwaInstallSnapshot = {
  platform: 'other', installed: false, canPrompt: false, updateReady: false, worker: 'unavailable',
};
const listeners = new Set<() => void>();
const observedPrompts = new WeakSet<Event>();
const warmedControllers = new WeakSet<ServiceWorker>();
let snapshot = initialSnapshot;
let initialized = false;
let pendingPrompt: InstallPrompt | undefined;
let prompting = false;

function publish(changes: Partial<PwaInstallSnapshot>) {
  const next = { ...snapshot, ...changes };
  if (next.platform === snapshot.platform && next.installed === snapshot.installed && next.canPrompt === snapshot.canPrompt &&
      next.updateReady === snapshot.updateReady && next.worker === snapshot.worker) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getPwaInstallSnapshot(): PwaInstallSnapshot {
  return snapshot;
}

export function usePwaInstall(): PwaInstallSnapshot {
  return useSyncExternalStore(subscribe, getPwaInstallSnapshot, () => initialSnapshot);
}

function identifyPlatform({ userAgent, platform, maxTouchPoints }: Navigator): PwaInstallSnapshot['platform'] {
  if (/iPad|iPhone|iPod/u.test(userAgent) || (maxTouchPoints > 1 && (/Macintosh/u.test(userAgent) || platform === 'MacIntel'))) return 'ios';
  if (/Android/u.test(userAgent)) return 'android';
  if (/Windows|Macintosh|Linux|X11|CrOS/u.test(userAgent)) return 'desktop';
  return 'other';
}

function updatePrompt(installed = snapshot.installed) {
  if (installed) pendingPrompt = undefined;
  publish({ installed, canPrompt: !!pendingPrompt && !prompting });
}

function savePrompt(event: Event) {
  if (snapshot.installed || observedPrompts.has(event) || !('prompt' in event) || typeof event.prompt !== 'function') return;
  event.preventDefault();
  observedPrompts.add(event);
  pendingPrompt = event as InstallPrompt;
  updatePrompt();
}

export async function requestPwaInstall(): Promise<InstallResult> {
  const saved = pendingPrompt;
  if (!saved || prompting || snapshot.installed) return 'unavailable';
  pendingPrompt = undefined;
  prompting = true;
  try {
    const choice = Promise.resolve(saved.userChoice).catch(() => undefined);
    const confirmation = saved.prompt();
    updatePrompt();
    const result = await confirmation ?? await choice;
    return result?.outcome === 'accepted' || result?.outcome === 'dismissed' ? result.outcome : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    prompting = false;
    updatePrompt();
  }
}

function warmBrandFonts(controller: ServiceWorker | null) {
  if (controller?.state !== 'activated' || warmedControllers.has(controller)) return;
  try {
    controller.postMessage({ type: 'warm-brand-fonts' });
    warmedControllers.add(controller);
  } catch { /* Прогрев шрифтов необязателен. */ }
}

function watchRegistration(container: ServiceWorkerContainer, registration: ServiceWorkerRegistration) {
  const observed = new WeakSet<ServiceWorker>();
  let installer = registration.installing;
  const refresh = () => {
    installer = registration.installing ?? installer;
    for (const worker of [installer, registration.waiting, registration.active, container.controller]) {
      if (!worker || observed.has(worker)) continue;
      observed.add(worker);
      worker.addEventListener('statechange', refresh);
    }
    const ready = container.controller?.state === 'activated' || registration.active?.state === 'activated';
    const updateReady = ready && registration.waiting?.state === 'installed';
    const failed = (!installer || installer.state === 'redundant') && !registration.waiting && !registration.active;
    publish({ worker: ready ? 'ready' : failed ? 'error' : 'registering', updateReady });
    warmBrandFonts(container.controller);
  };
  registration.addEventListener('updatefound', refresh);
  container.addEventListener('controllerchange', refresh);
  void container.ready.then(refresh, () => undefined);
  refresh();
}

async function registerWorker(container: ServiceWorkerContainer) {
  try {
    watchRegistration(container, await container.register('/sw.js', { scope: '/', updateViaCache: 'none' }));
  } catch {
    publish({ worker: container.controller?.state === 'activated' ? 'ready' : 'error' });
    warmBrandFonts(container.controller);
  }
}

export function bootstrapPwaInstall() {
  if (initialized || typeof window === 'undefined' || window.top !== window || window.location.pathname !== '/') return;
  initialized = true;

  const browser = window.navigator as StandaloneNavigator;
  let appInstalled = false;
  const displayMode = window.matchMedia('(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)');
  const refreshInstall = () => updatePrompt(appInstalled || browser.standalone === true || displayMode.matches);
  window.addEventListener('beforeinstallprompt', savePrompt);
  window.addEventListener('appinstalled', () => { appInstalled = true; refreshInstall(); });
  displayMode.addEventListener('change', refreshInstall);
  publish({ platform: identifyPlatform(browser) });
  refreshInstall();

  if (!import.meta.env.PROD || !window.isSecureContext) return;
  let container: ServiceWorkerContainer | undefined;
  try { container = browser.serviceWorker; }
  catch { publish({ worker: 'error' }); return; }
  if (!container) return;
  publish({ worker: container.controller?.state === 'activated' ? 'ready' : 'registering' });
  if (window.document.readyState === 'complete') void registerWorker(container);
  else window.addEventListener('load', () => { void registerWorker(container); }, { once: true });
}
