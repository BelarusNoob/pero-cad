// PERO_SHELL подставляется при сборке из путей и контрольных сумм файлов.
const origin = self.location.origin;
const shellCache = 'pero-cad-shell-' + PERO_SHELL.revision;
const ownCache = /^pero-cad-shell-[0-9a-f]{64}$/u;
const files = new Set(PERO_SHELL.files.map(file => file.path));
const canonicalUrl = path => new URL(path, origin).href;

async function completeShell(cache) {
  const have = new Set((await cache.keys()).map(request => request.url));
  return PERO_SHELL.files.every(file => have.has(canonicalUrl(file.path)));
}

async function installShell() {
  const existed = await caches.has(shellCache);
  const cache = await caches.open(shellCache);
  const alreadyComplete = existed && await completeShell(cache);
  try {
    await cache.addAll(PERO_SHELL.files.map(file => new Request(canonicalUrl(file.path), {
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'reload',
      integrity: file.integrity,
    })));
    if (!await completeShell(cache)) throw new Error('Сборка офлайн-оболочки загружена не полностью.');
  } catch (error) {
    if (!alreadyComplete) await caches.delete(shellCache).catch(() => undefined);
    throw error;
  }
}

self.addEventListener('install', event => {
  // Браузер ждёт закрытия вкладок, использующих предыдущий worker.
  event.waitUntil(installShell());
});

async function activateShell() {
  if (!await caches.has(shellCache) || !await completeShell(await caches.open(shellCache))) return;
  const old = (await caches.keys()).filter(name => name !== shellCache && ownCache.test(name));
  await Promise.all(old.map(name => caches.delete(name)));
  await self.clients.claim();
}

self.addEventListener('activate', event => {
  event.waitUntil(activateShell());
});

function shellPath(request) {
  if (request.method !== 'GET' || request.headers.has('Authorization') || request.headers.has('Range') ||
      request.destination === 'iframe' || request.destination === 'frame') return undefined;
  const address = new URL(request.url);
  if (address.origin !== origin || address.username || address.password) return undefined;
  if (request.mode === 'navigate') {
    return address.pathname === '/' && request.destination === 'document' ? '/' : undefined;
  }
  if (address.pathname !== '/' && !address.search && !address.hash && files.has(address.pathname)) return address.pathname;
}

async function loadShellResource(request, path) {
  try {
    if (await caches.has(shellCache)) {
      const cache = await caches.open(shellCache);
      if (path !== '/' || await completeShell(cache)) {
        const cached = await cache.match(canonicalUrl(path));
        if (cached) return cached;
      }
    }
  } catch {
    // При недоступном Cache Storage остаётся обычная загрузка.
  }
  return fetch(request);
}

self.addEventListener('fetch', event => {
  const path = shellPath(event.request);
  if (path) event.respondWith(loadShellResource(event.request, path));
});

const assignmentNotice = 'pero-assembly-assignment';
const assignmentUpdate = { type: 'assembly-assignment' };

async function appWindows() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return windows.filter(client => {
    const url = new URL(client.url);
    return url.origin === origin && url.pathname === '/';
  });
}

async function showAssignmentNotice() {
  await self.registration.showNotification('PERO CAD', {
    body: 'Назначения обновились.', tag: assignmentNotice, icon: '/assets/pero-pwa-v2-192.png',
  });
  for (const window of await appWindows()) window.postMessage(assignmentUpdate);
}

self.addEventListener('push', event => {
  try {
    if (event.data?.json()?.type === assignmentUpdate.type) event.waitUntil(showAssignmentNotice());
  } catch { /* Остальные уведомления этот worker не обрабатывает. */ }
});

async function openAssignments() {
  const [window] = await appWindows();
  if (window) {
    window.postMessage(assignmentUpdate);
    await window.focus();
  } else {
    await self.clients.openWindow(canonicalUrl('/'));
  }
}

self.addEventListener('notificationclick', event => {
  if (event.notification.tag !== assignmentNotice) return;
  event.notification.close();
  event.waitUntil(openAssignments());
});
