import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout } from 'node:timers';
import { countFixtureDoors, decodePng, designPrompt, editPrompt, wardrobeReferences } from './fixtures.mjs';

const modelID = 'qa-vision', providerID = 'opencode';
const marker = 'PEROCAD_TOOL_CONTRACT: ';
const location = { directory: '/workspace' };
const module = { id: 'wardrobe', name: 'Шкаф по эскизу', width: 600, height: 720, depth: 400, shelves: 1,
  drawers: 0, partitions: 0, plinth: 0, countertop: false, back: true, boardMaterial: 'board-white',
  frontMaterial: 'front-graphite', backMaterial: 'back-white', edgeMaterial: 'edge-white' };
const [, finish, specification] = wardrobeReferences(2);

function photoCount(files) {
  const image = files.find(file => file.source?.type === 'inline' && file.name === 'reference-1.png' &&
    file.uri?.startsWith('data:image/png;base64,'));
  assert.ok(image, 'Missing original image.');
  return countFixtureDoors(Buffer.from(image.uri.split(',', 2)[1], 'base64'));
}

function fixtureCommand(available, text, images) {
  const giving = (name, args) => { assert.ok(available.includes(name)); return { name, arguments: args }; };
  const edit = text.includes(editPrompt);
  if (available.includes('furniture_transcribe_card')) {
    assert.equal(images.length, 1);
    const raster = decodePng(Buffer.from(images[0].uri.split(',', 2)[1], 'base64'));
    assert.ok(raster.width >= 760 && raster.height >= 360);
    return giving('furniture_transcribe_card', {lines:['Спецификация шкафа','Корпус: белая ЛДСП, 16 мм.',
      'Спинка: белая ХДФ, 3 мм, накладная.', 'Наполнение: одна общая полка из ЛДСП 16 мм.']});
  }
  assert.ok(edit || text.includes(designPrompt), 'This provider is only for the declared synthetic scenarios.');
  if (available.includes('furniture_read_sources')) {
    assert.ok(images.length > 3);
    // All recognizable samples return a note; omit the drawing to exercise per-image recovery.
    const sources = images.slice(1).map((file, pos) => {
      const bytes = Buffer.from(file.uri.split(',', 2)[1], 'base64');
      const card = bytes.equals(specification.buffer), swatch = bytes.equals(finish.buffer);
      if (!swatch && !card) assert.equal(decodePng(bytes).width, 96);
      return { image: pos + 2, note: { role: card ? 'specification' : swatch ? 'appearance' : 'detail',
        subject: card ? 'Спецификация шкафа' : 'Образец отделки', layout: [], measured: [], uncertainty: [],
        requirements: card ? ['Одна общая полка из ЛДСП 16 мм', 'Белая накладная ХДФ 3 мм'] : ['МДФ Антрацит 18 мм'],
      } };
    });
    return giving('furniture_read_sources', { sources });
  }
  if (available.includes('furniture_read_reference')) return giving('furniture_read_reference', {
    subject: 'Шкаф с распашными фасадами', mounting: 'floor', coverage: 'single-full',
    drawers: 0, doors: photoCount(images), drawerArrangement: 'unclear', frontMachining: 'none',
    ringsPerFront: 0, handles: 'none', widthToHeight: null, carcass: 'laminated-board', front: 'laminated-board',
    hardware: [], observations: ['По рисунку различимы стыки между отдельными распашными фасадами.'],
    allowScaleEstimate: false, wantsDesign: true,
  });
  if (available.includes('furniture_compare_geometry')) {
    const ids = [...new Set([...text.matchAll(/Целевое изображение №(\d+)/gu)].map(match => Number(match[1])))];
    if (!ids.length) return giving('furniture_compare_geometry', { matches: true, differences: [] });
    assert.ok(images.length >= ids.length + 1, 'The comparison needs originals and a CAD projection.');
    assert.ok(images.at(-1).uri?.startsWith('data:image/png;base64,'), 'The real CAD projection must be a PNG.');
    if (ids.length === 1) return giving('furniture_compare_geometry', { comparison: 'compared', differences: [] });
    return giving('furniture_compare_geometry', { views: ids.map(image => ({ image, comparison: 'compared', differences: [] })) });
  }
  if (available.includes('furniture_read_source')) {
    assert.equal(images.length, 1, 'Read each original in its own context.');
    const bytes = Buffer.from(images[0].uri.split(',', 2)[1], 'base64');
    if (bytes.equals(finish.buffer)) return giving('furniture_read_source', {
      role: 'appearance', subject: 'Образец отделки фасада', layout: [], requirements: ['МДФ Антрацит 18 мм'], measured: [], uncertainty: [],
    });
    if (bytes.equals(specification.buffer)) return giving('furniture_read_source', {
      role: 'specification', subject: 'Спецификация шкафа', layout: [], measured: [], uncertainty: [],
      requirements: ['Белая ЛДСП 16 мм', 'Белая накладная ХДФ 3 мм', 'Одна общая полка из ЛДСП 16 мм'],
    });
    const raster = decodePng(bytes);
    if (raster.width === 96 && raster.height === 64) return giving('furniture_read_source', {
      role: 'detail', subject: 'Фрагмент отделки', layout: [], requirements: ['Матовая тёмная поверхность'], measured: [], uncertainty: [],
    });
    photoCount(images);
    // A completed provider call with unusable arguments must not discard the drawing.
    return giving('furniture_read_source', {
      layout: null, measured: [{ mm: 'unreadable' }],
    });
  }
  if (edit) {
    const params = { width: 800, shelves: 2 };
    if (available.includes('furniture_edit_objects')) return giving('furniture_edit_objects', {
      operations: [{ action: 'setParameters', target: { kind: 'module', id: module.id }, params }],
    });
    if (available.includes('furniture_edit_selection')) return giving('furniture_edit_selection', {
      changes: [{ action: 'setParameters', kind: 'module', ids: [module.id], params }],
    });
    return giving('furniture_apply', { text: 'Ширина изменена, добавлена полка.', modules: [{ id: module.id, ...params }] });
  }
  const doors = photoCount(images);
  if (available.includes('furniture_apply')) return giving('furniture_apply', {
    text: 'Собран шкаф по эскизу.', modules: [{ ...module, doors }],
  });
  return giving('furniture_build_casework', { id: module.id, name: module.name, width: 600, height: 720, depth: 400,
    bottomAboveFloor: 0, drawerCount: 0, drawerLayout: 'stacked', doors, shelves: 1,
    bodyMaterialId: module.boardMaterial, frontMaterialId: module.frontMaterial });
}

function action(body) {
  assert.equal(typeof body.text, 'string');
  assert.ok(body.files === undefined || Array.isArray(body.files));
  const lines = body.text.trimEnd().split('\n');
  const wire = lines.pop();
  assert.ok(wire?.startsWith(marker), 'No typed CAD tool contract.');
  const tools = JSON.parse(wire.slice(marker.length));
  assert.ok(Array.isArray(tools) && tools.length && tools.every(tool =>
    typeof tool.name === 'string' && /^furniture_[a-z_]+$/u.test(tool.name) &&
    typeof tool.parameters === 'object' && tool.parameters !== null));
  return fixtureCommand(tools.map(tool => tool.name), lines.join('\n'), body.files ?? []);
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    assert.ok(length <= 4 * 1024 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function createFakeProvider() {
  const sessions = new Map();
  const streams = new Set();
  const event = (sessionID, type, data = {}) => {
    const line = 'data: ' + JSON.stringify({ id: 'evt_qa_' + randomUUID(), type, data: { sessionID, ...data } }) + '\n\n';
    for (const stream of streams) stream.write(line);
  };
  const stop = row => {
    clearTimeout(row.timer);
    for (const waiter of row.waiters) json(waiter, 409, { error: 'Synthetic session interrupted.' });
    row.waiters.clear();
  };
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://fake-provider');
      const { pathname } = url, { method } = request;
      if (method === 'GET' && pathname === '/healthz') return json(response, 200, { ok: true, protocol: 2 });
      if (method === 'GET' && pathname === '/api/info') return json(response, 200, { version: '2.4.1', location });
      if (method === 'GET' && pathname === '/api/model') {
        assert.equal(url.searchParams.get('types'), 'chat');
        return json(response, 200, { location, data: [{
          id: modelID, modelID, providerID, type: 'chat', name: 'QA Vision', enabled: true, status: 'active',
          cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
          capabilities: { input: ['text', 'image'], output: ['text'], tools: true }, variants: [],
          limit: { context: 128000, output: 16000 },
        }] });
      }
      if (method === 'GET' && pathname === '/api/event') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        response.write(': connected\n\n');
        streams.add(response);
        const end = setTimeout(() => response.end(), 1400);
        response.on('close', () => { clearTimeout(end); streams.delete(response); });
        return;
      }
      if (method === 'POST' && pathname === '/api/session') {
        const body = await readJson(request);
        assert.equal(body.model?.providerID, providerID);
        assert.equal(body.model?.id, modelID);
        assert.ok(body.permissions?.some(rule => rule.action === '*' && rule.resource === '*' && rule.effect === 'deny'));
        assert.ok(body.permissions?.some(rule => rule.action === 'tool.use' && rule.resource === '*' && rule.effect === 'deny'));
        const id = 'ses_qa_' + randomUUID();
        sessions.set(id, { waiters: new Set() });
        return json(response, 200, { data: { id, title: 'Synthetic V2 test session' } });
      }
      const waiting = /^\/api\/experimental\/session\/(ses_qa_[a-z0-9-]+)\/wait$/u.exec(pathname);
      if (method === 'POST' && waiting && sessions.has(waiting[1])) {
        const row = sessions.get(waiting[1]);
        if (row.reply) { response.writeHead(204); response.end(); }
        else {
          row.waiters.add(response);
          response.on('close', () => row.waiters.delete(response));
        }
        return;
      }
      const path = /^\/api\/session\/(ses_qa_[a-z0-9-]+)(?:\/(prompt|message|interrupt))?$/u.exec(pathname);
      if (!path || !sessions.has(path[1])) return json(response, 404, { error: 'Unknown V2 QA endpoint.' });
      const [, id, operation] = path, row = sessions.get(id);
      if (method === 'DELETE' && !operation) {
        stop(row); sessions.delete(id); response.writeHead(204); response.end(); return;
      }
      if (method === 'POST' && operation === 'interrupt') {
        stop(row); response.writeHead(204); response.end(); return;
      }
      if (method === 'GET' && operation === 'message') return json(response, 200, {
        data: row.reply ? [row.reply] : [], cursor: {},
      });
      if (method === 'POST' && operation === 'prompt') {
        assert.ok(!row.timer && !row.reply, 'This synthetic session only accepts one prompt.');
        const body = await readJson(request);
        const structured = action(body);
        const text = JSON.stringify(structured);
        const messageID = 'msg_qa_' + randomUUID();
        event(id, 'session.execution.started', { messageID });
        row.timer = setTimeout(() => {
          if (!sessions.has(id)) return;
          row.reply = { id: messageID, type: 'assistant', model: { providerID, id: modelID },
            time: { completed: Date.now() }, finish: 'stop', content: [{ type: 'text', text }] };
          event(id, 'session.text.delta', { messageID, delta: text });
          event(id, 'session.execution.succeeded', { messageID });
          for (const waiter of row.waiters) { waiter.writeHead(204); waiter.end(); }
          row.waiters.clear();
        }, 450);
        return json(response, 200, { data: { id: 'msg_qa_' + randomUUID(), sessionID: id, type: 'user' } });
      }
      return json(response, 404, { error: 'Unknown V2 QA operation.' });
    } catch {
      if (!response.headersSent) json(response, 422, { error: 'Rejected a request outside the deterministic V2 QA contract.' });
      else response.end();
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '8909' } } });
  assert.ok(['127.0.0.1', '0.0.0.0'].includes(values.host), 'Use loopback or a private CI Docker network.');
  const port = Number(values.port);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  createFakeProvider().listen(port, values.host, () => console.log('Deterministic V2 QA vision provider listening on port ' + port));
}
