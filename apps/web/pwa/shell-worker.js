// PERO_SHELL подставляется при сборке из путей и контрольных сумм файлов.
const origin = self.location.origin;
const shellCache = 'pero-cad-shell-' + PERO_SHELL.revision;
const ownCache = /^pero-cad-shell-[0-9a-f]{64}$/u;
const brandFontCache = 'pero-cad-brand-fonts-' + PERO_SHELL.fontRevision;
const ownFontCache = /^pero-cad-brand-fonts-[0-9a-f]{64}$/u;
const files = new Set(PERO_SHELL.files.map(file => file.path));
const brandFonts = new Map(PERO_SHELL.fonts.map(file => [file.path, file]));
const pendingFonts = new Map();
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
  if (address.pathname !== '/' && !address.search && !address.hash && (files.has(address.pathname) || brandFonts.has(address.pathname)))
    return address.pathname;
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

async function fetchBrandFont({ path, bytes, integrity }) {
  const url = canonicalUrl(path);
  let cache;
  try {
    if (await caches.has(brandFontCache)) {
      cache = await caches.open(brandFontCache);
      const cached = await cache.match(url);
      if (cached) return cached;
    }
  } catch { /* Шрифт остаётся доступен по сети. */ }

  const response = await fetch(new Request(url, {
    credentials: 'omit', mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    cache: 'force-cache', integrity,
  }));
  if (response.status !== 200) return response;
  if ((await response.clone().arrayBuffer()).byteLength !== bytes) return Response.error();
  try {
    cache ??= await caches.open(brandFontCache);
    await cache.put(url, response.clone());
  }
  catch { /* Подтверждённый шрифт можно отдать и при сбое записи. */ }
  return response;
}

function loadBrandFont(path) {
  let pending = pendingFonts.get(path);
  if (!pending) {
    pending = fetchBrandFont(brandFonts.get(path)).finally(() => pendingFonts.delete(path));
    pendingFonts.set(path, pending);
  }
  return pending;
}

async function warmBrandFontCache() {
  await Promise.allSettled([...brandFonts.keys()].map(loadBrandFont));
  try {
    const obsolete = (await caches.keys()).filter(name => name !== brandFontCache && ownFontCache.test(name));
    await Promise.all(obsolete.map(name => caches.delete(name)));
  } catch { /* Очистка версий шрифтов необязательна. */ }
}

self.addEventListener('message', event => {
  const { data, source } = event;
  if (!data || typeof data !== 'object' || data.type !== 'warm-brand-fonts' || Object.keys(data).length !== 1 ||
      source?.type !== 'window' || source.frameType === 'nested') return;
  const address = new URL(source.url);
  if (address.origin !== origin || address.pathname !== '/') return;
  event.waitUntil(warmBrandFontCache());
});

self.addEventListener('fetch', event => {
  const path = shellPath(event.request);
  if (!path) return;
  event.respondWith(brandFonts.has(path) ? loadBrandFont(path).then(response => response.clone()) : loadShellResource(event.request, path));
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
