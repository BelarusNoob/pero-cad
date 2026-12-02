import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { archiveUrl, createProject, login } from './driver.mjs';

const door = { authenticated: true, demoAvailable: false, demoSession: false, role: 'sysadmin' };
const invite = 'isolated-navigation-test';
const model = 'opencode-go/glm-5.3-flash';
const snapshot = (name, updatedAt = '2026-03-01T12:00:00.000Z') => ({
  id: randomUUID(), name, updatedAt, status: 'idle', messages: [], revisions: [],
});
const summary = ({ id, name, updatedAt }) => ({ id, name, updatedAt, pending: false });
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

async function withBrowser(browser, base, handler, check, beforeNavigation) {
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
    if (beforeNavigation) await beforeNavigation(page);
    return await check(page);
  } finally { await context.close(); }
}

async function deepLink(browser, base) {
  const archived = snapshot('Проект по прямой ссылке'), newest = snapshot('Последний проект');
  const history = [newest, ...Array.from({ length: 80 }, (_, index) => snapshot('Архивный проект ' + index))];
  const started = deferred(), release = deferred();
  try {
    await withBrowser(browser, base, async (route, request, path) => {
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/session') return route.fulfill({ json: door });
      if (path === '/api/web/projects') return route.fulfill({ json: { projects: history.map(summary) } });
      if (path === endpoint(archived)) {
        started.release();
        await release.result;
        return route.fulfill({ json: { project: archived } }).catch(() => {});
      }
      if (path === endpoint(newest)) return route.fulfill({ json: { project: newest } });
      return route.abort();
    }, async page => {
      await page.goto(new URL('/?project=' + archived.id, base).href);
      await waitForSignal(started,'The explicit project detail request did not start.');
      await page.getByRole('button', { name: /^Последний проект/u }).waitFor({ state: 'visible' });
      assert.ok(atProject(page, archived), 'The summary list replaced an explicit project route while its details were loading.');
      release.release();
      await chatHeading(page, archived.name).waitFor({ state: 'visible' });
      assert.ok(atProject(page, archived));
    });
  } finally { release.release(); }
}

async function oldReadAfterCreate(browser, base) {
  const previous = snapshot('Предыдущий проект');
  const next = snapshot('', '2026-03-02T12:00:00.000Z');
  const staleList = deferred(), staleRefresh = deferred(), refreshStarted = deferred();
  let session=false, previousGets=0, posts=0, nextGets=0;
  const log = [];
  try {
    await withBrowser(browser, base, async (route, request, path) => {
      if (path === '/api/web/session') {
        if (request.method() === 'POST') {
          assert.equal(request.postDataJSON().token, invite);
          session=true;
        }
        return route.fulfill({ json: { ...door, authenticated: session } });
      }
      if (path === '/api/web/projects' && request.method() === 'POST') {
        posts++;
        next.name=request.postDataJSON().name;
        return route.fulfill({ status: 201, json: { project: next } });
      }
      if (request.method() !== 'GET') return route.abort();
      if (path === '/api/web/projects') {
        await staleList.result;
        return route.fulfill({ json: { projects: [{ ...summary(previous), pending: true }] } }).catch(() => {});
      }
      if (path === endpoint(previous)) {
        if (++previousGets===1) return route.fulfill({ json: { project: previous } });
        refreshStarted.release();
        await staleRefresh.result;
        return route.fulfill({ status: 401, json: { error: 'Просроченный ответ предыдущего проекта.' } }).catch(() => {});
      }
      if (path === endpoint(next)) {
        nextGets++;
        return route.fulfill({ json: { project: next } });
      }
      return route.abort();
    }, async page => {
      const start = new URL('/?project=' + previous.id, base);
      await login(page, start, invite);
      await chatHeading(page, previous.name).waitFor({ state: 'visible' });
      staleList.release();
      await waitForSignal(refreshStarted,'The refresh of the original project did not start.');
      const entry={};
      await createProject(page, base, entry, async () => { log.push([entry.projectId, entry.projectOpen.phase]); });
      assert.deepEqual(log.map(([,phase])=>phase), ['workspace','ready']);
      assert.ok(log.every(([id])=>id===next.id));
      assert.equal(entry.projectOpen.openedBy,'ui');
      const oldResponse = page.waitForResponse(response => new URL(response.url()).pathname===endpoint(previous) && response.status()===401);
      staleRefresh.release();
      await oldResponse;
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.ok(atProject(page, next));
      assert.ok(await chatHeading(page, next.name).isVisible(), 'A late response for the old project removed the newly opened project.');
      assert.equal(posts,1);
      assert.equal(nextGets,0,'The acknowledged project should open directly from the POST snapshot.');
    }, page => page.addInitScript(() => {
      document.addEventListener('submit', event => {
        if (event.isTrusted && event.target.closest('dialog') && event.target.querySelector('input[type="text"]'))
          event.target.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
      }, { capture: true });
    }));
  } finally { staleList.release(); staleRefresh.release(); }
}

async function confirmedReadOnlyRecovery(browser, base) {
  const earlier = snapshot('Проект в прежнем списке');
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
    if (path === '/api/web/projects') return route.fulfill({ json: { projects: [summary(earlier)] } });
    if (path === endpoint(earlier)) return route.fulfill({ json: { project: earlier } });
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
    await page.goto(archiveUrl(base).href);
    await chatHeading(page, earlier.name).waitFor({ state: 'visible' });
    const entry={};
    await createProject(page, base, entry, async () => { records.push([entry.projectId, entry.projectOpen.phase]); });
    assert.ok(atProject(page, created));
    assert.equal(entry.projectOpen.openedBy,'confirmed-link');
    assert.equal(entry.projectOpen.postStatus,201);
    assert.ok(entry.projectOpen.workspaceMs>=entry.projectOpen.initialWorkspaceMs);
    assert.deepEqual(records.map(([,phase])=>phase),['workspace','recovery','ready']);
    assert.ok(records.every(([id])=>id===created.id));
    assert.equal(posts,1);
    assert.equal(reads,1);
    assert.equal(confirmedNavigations,1,'The recovery must open the acknowledged ID exactly once.');
  }, page => page.addInitScript(() => {
    // Keep Chromium's acknowledged network response visible to the runner,
    // while simulating application data becoming unavailable after its POST.
    const fetch=window.fetch.bind(window);
    window.fetch=async (resource,init) => {
      const response=await fetch(resource,init);
      if (init?.method==='POST' && new URL(String(resource),location.href).pathname==='/api/web/projects')
        await new Promise(() => {});
      return response;
    };
  }));
}

export async function verifyProjectNavigation(browser, base) {
  assert.ok(['127.0.0.1','localhost','[::1]','web'].includes(base.hostname), 'Project navigation uses an isolated CI origin.');
  await deepLink(browser,base);
  await oldReadAfterCreate(browser,base);
  await confirmedReadOnlyRecovery(browser,base);
  return { directLinkRetained: true, staleRefreshIgnored: true, repeatedSubmitSuppressed: true,
    postAcknowledgedBeforeUi: true, recoveredWithOnePost: true };
}
