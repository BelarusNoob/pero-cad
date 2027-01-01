const studioPath = '/api/web/studio/';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Та же цепочка, что в initialSelection. Уровень без родителя не имеет смысла.
export function studioLocation(url: string): string {
  const query = url.indexOf('?');
  if (query === -1) return studioPath;
  const source = new URLSearchParams(url.slice(query + 1));
  const target = new URLSearchParams();
  for (const name of ['item', 'revision', 'assembly']) {
    const values = source.getAll(name);
    if (values.length !== 1 || !uuid.test(values[0])) break;
    target.set(name, values[0]);
  }
  return target.size ? studioPath + '?' + target.toString() : studioPath;
}

// После редиректа браузер сохраняет фрагмент. Старые ссылки разбираем до
// запуска Студии и переносим токен только во фрагмент клиентской страницы.
export const clientEntry = `
(() => {
  const fragment = new URLSearchParams(location.hash.slice(1));
  for (const key of ['confirm-email', 'review', 'approval3d']) {
    if (!fragment.has(key)) continue;
    const link = new URLSearchParams([[key, fragment.get(key)]]);
    location.replace('/api/web/client#' + link.toString());
    return;
  }
})();
`;

// Старый worker мог ответить на переход к / из кеша. Сменяем его сразу,
// без перезагрузки открытых вкладок и без вмешательства в другие кеши.
export const retireShell = `
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.clients.claim();
  await self.registration.unregister();
  try {
    const shells = (await caches.keys()).filter(key => /^pero-cad-shell-[0-9a-f]{64}$/.test(key));
    await Promise.all(shells.map(key => caches.delete(key)));
  } catch {
    // При недоступном Cache Storage старый обработчик всё равно отключён.
  }
})()));
`;
