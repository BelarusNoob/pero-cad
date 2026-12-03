import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProject } from './driver.mjs';

const door = { authenticated: true, demoAvailable: false, demoSession: false, role: 'sysadmin' };
const model = 'opencode-go/glm-5.3-flash';
const snapshot = (name, updatedAt = '2026-03-01T12:00:00.000Z') => ({
  id: randomUUID(), name, updatedAt, status: 'idle', messages: [], revisions: [],
});
const endpoint = project => '/api/web/projects/' + project.id;
const atProject = (page, project) => new URL(page.url()).searchParams.get('project') === project.id;
const chatHeading = (page, name) => page.getByRole('complementary', { name: 'Переписка', exact: true })
  .getByRole('heading', { name, exact: true });
const deferred = () => {
  let release;
  const result = new Promise(resolve => { release = resolve; });
  return { result, release };
};

async function waitForSignal(signal, message) {
  let timer;
  try { await Promise.race([signal.result, new Promise((_,reject)=>{ timer=setTimeout(()=>reject(new Error(message)),9_000); })]); }
  finally { clearTimeout(timer); }
}

async function withBrowser(browser, base, handler, check) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  try {
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== base.origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
      if (url.pathname === '/api/web/models') return route.fulfill({ json: {
        defaultId: model, models: [{ id: model, name: 'GLM 5.3 Flash', provider: 'opencode-go', available: true, vision: true, chat: true }],
      } });
      return handler(route, request, url.pathname);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(9_000);
    return await check(page);
  } finally { await context.close(); }
}

async function deepLink(browser, base) {
  const archived = snapshot('Проект по прямой ссылке');
  const started = deferred(), release = deferred();
  let listReads = 0;
  try {
    await withBrowser(browser, base, async (route, request, path) => {
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/session') return route.fulfill({ json: door });
      if (path === '/api/web/projects') listReads++;
      if (path === endpoint(archived)) {
        started.release();
        await release.result;
        return route.fulfill({ json: { project: archived } }).catch(() => {});
      }
      return route.abort();
    }, async page => {
      await page.goto(new URL('/?project=' + archived.id, base).href);
      await waitForSignal(started,'The explicit project detail request did not start.');
      assert.ok(atProject(page, archived), 'The explicit project route stayed open while its details were loading.');
      release.release();
      await chatHeading(page, archived.name).waitFor({ state: 'visible' });
      assert.ok(atProject(page, archived));
      assert.equal(listReads, 0, 'An explicit project does not request the retired list.');
    });
  } finally { release.release(); }
}

async function lateProjectRead(browser, base) {
  const previous = snapshot('Предыдущий проект');
  const next = snapshot('Следующий проект', '2026-03-02T12:00:00.000Z');
  const oldRequestStarted = deferred(), oldResponse = deferred();
  try {
    await withBrowser(browser, base, async (route, request, path) => {
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/session') return route.fulfill({ json: door });
      if (path === endpoint(previous)) {
        oldRequestStarted.release();
        await oldResponse.result;
        return route.fulfill({ status: 401, json: { error: 'Просроченный ответ предыдущего проекта.' } }).catch(() => {});
      }
      if (path === endpoint(next)) return route.fulfill({ json: { project: next } });
      return route.abort();
    }, async page => {
      await page.goto(new URL('/?project=' + previous.id, base).href);
      await waitForSignal(oldRequestStarted, 'The previous project request did not start.');
      await page.evaluate(projectId => {
        history.pushState(null, '', '/?project=' + projectId);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, next.id);
      await chatHeading(page, next.name).waitFor({ state: 'visible' });
      oldResponse.release();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.ok(atProject(page, next));
      assert.ok(await chatHeading(page, next.name).isVisible(), 'A late response for the old project removed the newly opened project.');
    });
  } finally { oldResponse.release(); }
}

async function confirmedDirectOpen(browser, base) {
  const created = snapshot('', '2026-03-02T12:00:00.000Z');
  let posts=0, reads=0, confirmedNavigations=0;
  const records=[];
  await withBrowser(browser, base, async (route, request, path) => {
    if (path === '/api/web/session') return route.fulfill({ json: door });
    if (path === '/api/web/projects' && request.method() === 'POST') {
      posts++;
      created.name=request.postDataJSON().name;
      return route.fulfill({ status: 201, json: { project: created } });
    }
    if (request.method() !== 'GET') return route.abort();
    if (path === endpoint(created)) {
      reads++;
      return route.fulfill({ json: { project: created } });
    }
    return route.abort();
  }, async page => {
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame()===page.mainFrame() &&
          new URL(request.url()).searchParams.get('project')===created.id) {
        assert.equal(request.method(),'GET');
        confirmedNavigations++;
      }
    });
    await page.goto(new URL('/', base).href);
    await page.getByRole('button', { name: 'Загрузить модель', exact: true }).waitFor({ state: 'visible' });
    const entry={};
    await createProject(page, base, entry, async () => { records.push([entry.projectId, entry.projectOpen.phase]); });
    assert.ok(atProject(page, created));
    assert.equal(entry.projectOpen.openedBy,'confirmed-link');
    assert.equal(entry.projectOpen.postStatus,201);
    assert.equal(entry.projectOpen.navigationStatus, 200);
    assert.deepEqual(records.map(([,phase])=>phase),['workspace','ready']);
    assert.ok(records.every(([id])=>id===created.id));
    assert.equal(posts,1);
    assert.equal(reads,1);
    assert.equal(confirmedNavigations,1,'The workspace must open the acknowledged ID exactly once.');
  });
}

export async function verifyProjectNavigation(browser, base) {
  assert.ok(['127.0.0.1','localhost','[::1]','web'].includes(base.hostname), 'Project navigation uses an isolated CI origin.');
  await deepLink(browser,base);
  await lateProjectRead(browser,base);
  await confirmedDirectOpen(browser,base);
  return { directLinkRetained: true, staleRefreshIgnored: true, postAcknowledgedBeforeUi: true, openedWithOnePost: true };
}
