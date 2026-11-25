import assert from 'node:assert/strict';

/** Browser-only pixel measurement. The grid is translucent and dimensions use a separate 2D canvas. */
export function observeFurniturePaint() {
  const state = window.__peroViewerPaint = { first: null, rotated: null, dragAt: null, armDrag: false };
  const width = 144, height = 112;
  const reader = document.createElement('canvas');
  reader.width = width;
  reader.height = height;
  const ctx = reader.getContext('2d', { willReadFrequently: true });
  let queued = false, mask, dragFrom;
  function sample(canvas) {
    queued = false;
    if (!canvas.isConnected || !canvas.clientWidth || !ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(canvas, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const next = new Uint8Array(width * height);
    let count = 0, difference = 0, union = 0, xmin = width, xmax = 0, ymin = height, ymax = 0;
    for (let i = 0; i < next.length; i++) {
      if (pixels[i * 4 + 3] >= 235) {
        next[i] = 1; count++;
        const x = i % width, y = Math.floor(i / width);
        xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
        ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
      }
      if (dragFrom && next[i] !== dragFrom[i]) difference++;
      if (dragFrom && (next[i] || dragFrom[i])) union++;
    }
    if (count < 60 || xmax - xmin < 8 || ymax - ymin < 15) return;
    const at = performance.now();
    state.first ??= { at, opaqueSamples: count, bounds: [xmin, ymin, xmax, ymax] };
    if (state.dragAt !== null && !state.rotated && difference > Math.max(15, union * .065)) {
      state.rotated = { at, latency: at - state.dragAt, changedSamples: difference };
    }
    mask = next;
  }
  document.addEventListener('pointerdown', event => {
    if (state.armDrag && event.target instanceof HTMLCanvasElement && event.target.closest('.viewport-host')) dragFrom = mask;
  }, true);
  document.addEventListener('pointermove', event => {
    if (dragFrom && event.buttons && state.dragAt === null) state.dragAt = performance.now();
  }, true);
  for (const Context of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Context) continue;
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const proto = Context.prototype, draw = proto[name];
      if (typeof draw !== 'function') continue;
      proto[name] = function (...args) {
        const result = draw.apply(this, args);
        if (args[0] === this.TRIANGLES && !queued && (!state.first || state.armDrag && !state.rotated) &&
            this.canvas instanceof HTMLCanvasElement && this.canvas.closest('.viewport-host') &&
            this.getParameter(this.FRAMEBUFFER_BINDING) === null) {
          queued = true;
          const canvas = this.canvas;
          queueMicrotask(() => sample(canvas));
        }
        return result;
      };
    }
  }
}

export async function measureFurnitureInteraction(page, timeout = 45_000) {
  await page.waitForFunction(() => window.__peroViewerPaint?.first, undefined, { timeout, polling: 20 });
  const canvas = page.locator('.viewport-host canvas').first();
  const box = await canvas.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 100);
  const x = box.x + box.width * .63, y = box.y + box.height * .55;
  await page.evaluate(() => { window.__peroViewerPaint.armDrag = true; });
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + Math.min(box.width * .18, 150), y + 22, { steps: 5 });
    await page.waitForFunction(() => window.__peroViewerPaint.rotated, undefined, { timeout, polling: 20 });
  } finally { await page.mouse.up(); }
  return page.evaluate(() => {
    const {first, rotated} = window.__peroViewerPaint;
    return { firstPaintMs: Math.round(first.at), interactiveMs: Math.round(rotated.at),
      dragLatencyMs: Math.round(rotated.latency), opaqueSamples: first.opaqueSamples, changedSamples: rotated.changedSamples };
  });
}

/** Exercise the actual web bundle before a single high-resolution GLB byte is available. */
export async function verifyProgressiveViewer(browser, base) {
  const id = '95f3ead1-bc04-4dcc-a534-bcd591f08b7d', revisionId = '34881eda-66e1-409f-9204-a0ef37835890';
  const path = '/api/web/projects/' + id, glb = path + '/revisions/' + revisionId + '/glb';
  const materialId = 'turned-wood-custom', moduleId = 'sample';
  const rotation = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  const solids = [];
  function vertical(name, x, y, z, radius, height, geometry) {
    solids.push({ id: 'sample-' + solids.length + '/solid', moduleId, name, role: 'decor', materialId,
      frame: { origin: [x, y, z], rotation }, min: [x-radius, y, z-radius], max: [x+radius, y+height, z+radius], geometry });
  }
  vertical('Стойка', 55, 0, 60, 55, 920, { kind: 'revolution', height: 920, bottomRadius: 55, topRadius: 40 });
  for (let i = 0; i < 12; i++) {
    const r = 24, diameter = 2 * r;
    vertical('Точёная вставка ' + (i+1), 240, 80 + i * 63, 95, r, diameter, { kind: 'turned', profile: [
      { type:'arc', start:[0,0], end:[r,r], center:[0,r], clockwise:false },
      { type:'arc', start:[r,r], end:[0,diameter], center:[0,r], clockwise:false },
      { type:'line', start:[0,diameter], end:[0,0] },
    ] });
  }
  const scene = { units: 'mm', name: 'Стенд', bounds: { min: [0,0,5], max: [264,920,119] },
    groups: [], modules: [{ id: moduleId, name: 'Стенд' }], panels: [], solids, motions: [],
    materials: [{ id: materialId, name: 'Дерево', kind:'component', color:'#ad7556', unit:'шт', thickness:0 }] };
  const project = { id, name: 'Проверка просмотра', status: 'ready', pending: false, messages: [], activeRevisionId: revisionId,
    updatedAt: new Date().toISOString(), revisions: [{ id: revisionId, number: 1, createdAt: new Date().toISOString(), scene,
      glb: { url: glb+'?v=4' }, bazis: { status: 'ready', url: path+'/revisions/'+revisionId+'/bazis' } }] };
  const ctx = await browser.newContext({ viewport:{width:1280,height:860}, serviceWorkers:'block' });
  let release, waitingForGlb = false;
  const blocked = new Promise(resolve => { release=resolve; });
  try {
    await ctx.addInitScript(observeFurniturePaint);
    await ctx.route('**/api/web/**', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() !== 'GET') return route.abort();
      if (url.pathname === glb) {
        waitingForGlb=true;
        await blocked;
        return route.fulfill({status:503,body:''}).catch(()=>{});
      }
      if (url.pathname === path) return route.fulfill({json:{project}});
      if (url.pathname === '/api/web/session') return route.fulfill({json:{authenticated:true,demoAvailable:false}});
      if (url.pathname === '/api/web/projects') return route.fulfill({json:{projects:[{id,name:project.name,updatedAt:project.updatedAt,pending:false}]}});
      if (url.pathname === '/api/web/models') return route.fulfill({json:{defaultId:'opencode-go/glm-5.3-flash',models:[]}});
      return route.fulfill({status:404,body:''});
    });
    const page = await ctx.newPage(), errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(new URL('/?project='+id,base).href,{waitUntil:'domcontentloaded'});
    const timing=await measureFurnitureInteraction(page,10_000);
    const viewport=page.locator('.viewport-host');
    assert.equal(await viewport.getAttribute('data-rendered-parts'),String(solids.length));
    if(!waitingForGlb) await page.waitForRequest(request=>new URL(request.url()).pathname===glb,{timeout:5000});
    assert.ok(waitingForGlb,'The detailed GLB must remain pending during this test.');
    release();
    await page.waitForFunction(()=>document.querySelector('.viewport-host')?.dataset.modelPhase==='limited',undefined,{timeout:6000});
    assert.equal(await viewport.getAttribute('data-rendered-parts'),String(solids.length));
    assert.deepEqual(errors,[]);
    return { ...timing, visibleParts:solids.length, rotatedBeforeGlb:true, previewRetainedAfterNetworkError:true };
  } finally {
    release();
    await ctx.close();
  }
}
