import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setTimeout } from 'node:timers';
import { countFixtureDoors, designPrompt, editPrompt } from './fixtures.mjs';

const { values } = parseArgs({ options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '8909' } } });
assert.ok(['127.0.0.1', '0.0.0.0'].includes(values.host), 'Use loopback or a private CI Docker network.');
const port = Number(values.port);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const modelID = 'qa-vision', providerID = 'opencode';
const sessions = new Map(), streams = new Set();
const module = { id: 'wardrobe', name: 'Шкаф по эскизу', width: 600, height: 720, depth: 400, shelves: 1,
  drawers: 0, partitions: 0, plinth: 0, countertop: false, back: true, boardMaterial: 'board-white',
  frontMaterial: 'front-sage', backMaterial: 'back-white', edgeMaterial: 'edge-white' };

function photoCount(parts) {
  const input = parts.filter(part => part.type === 'file' && part.mime === 'image/png' && part.url?.startsWith('data:image/png;base64,'));
  assert.ok(input.length >= 1 && input[0].filename === 'reference.png', 'Missing original image.');
  return countFixtureDoors(Buffer.from(input[0].url.split(',', 2)[1], 'base64'));
}

function action(body) {
  assert.deepEqual(body.model, { providerID, modelID });
  const schema = body.format?.schema;
  assert.ok(schema && Array.isArray(body.parts));
  const single = /Верни аргументы (furniture_[a-z_]+) по схеме\./u.exec(body.system)?.[1];
  const available = schema.properties?.name?.enum ?? [single];
  const giving = (name, args) => { assert.ok(available.includes(name)); return single ? args : { name, arguments: args }; };
  const text = body.parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const edit = text.includes(editPrompt);
  assert.ok(edit || text.includes(designPrompt), 'This provider is only for the declared synthetic scenarios.');
  if (available.includes('furniture_read_reference')) return giving('furniture_read_reference', {
    subject: 'Шкаф с распашными фасадами', mounting: 'floor', coverage: 'single-full',
    drawers: 0, doors: photoCount(body.parts), drawerArrangement: 'unclear', frontMachining: 'none',
    ringsPerFront: 0, handles: 'none', widthToHeight: null, carcass: 'laminated-board', front: 'laminated-board',
    hardware: [], observations: ['По рисунку различимы стыки между отдельными распашными фасадами.'],
    allowScaleEstimate: false, wantsDesign: true,
  });
  if (available.includes('furniture_compare_geometry')) return giving('furniture_compare_geometry', { matches: true, differences: [] });
  if (available.includes('furniture_read_source')) {
    photoCount(body.parts);
    return giving('furniture_read_source', {
      role: 'appearance', subject: 'Шкаф с распашными фасадами', layout: [], requirements: [], measured: [], uncertainty: [],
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
  const doors = photoCount(body.parts);
  if (available.includes('furniture_apply')) return giving('furniture_apply', {
    text: 'Собран шкаф по эскизу.', modules: [{ ...module, doors }],
  });
  return giving('furniture_build_casework', { id: module.id, name: module.name, width: 600, height: 720, depth: 400,
    bottomAboveFloor: 0, drawerCount: 0, drawerLayout: 'stacked', doors, shelves: 1,
    bodyMaterialId: module.boardMaterial, frontMaterialId: module.frontMaterial });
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

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://fake-provider');
    const { method } = request;
    if (method === 'GET' && pathname === '/healthz') return json(response, 200, { ok: true });
    if (method === 'GET' && pathname === '/config/providers') return json(response, 200, {
      providers: [{ id: providerID, models: { [modelID]: {
        id: modelID, name: 'QA Vision', cost: { input: 0, output: 0 },
        capabilities: { input: { image: true }, toolcall: true }, variants: {},
      } } }],
    });
    if (method === 'GET' && pathname === '/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write(': connected\n\n');
      streams.add(response);
      const end = setTimeout(() => response.end(), 800);
      response.on('close', () => { clearTimeout(end); streams.delete(response); });
      return;
    }
    if (method === 'GET' && pathname === '/session/status')
      return json(response, 200, Object.fromEntries([...sessions].map(([id, row]) => [id, { type: row.busy ? 'busy' : 'idle' }])));
    if (method === 'POST' && pathname === '/session') {
      await readJson(request);
      const id = 'ses_qa_' + randomUUID();
      sessions.set(id, { busy: true });
      return json(response, 200, { id });
    }
    const path = /^\/session\/(ses_qa_[a-z0-9-]+)(?:\/(prompt_async|message))?$/u.exec(pathname);
    if (!path || !sessions.has(path[1])) return json(response, 404, { error: 'Unknown QA endpoint.' });
    const [, id, operation] = path, row = sessions.get(id);
    if (method === 'DELETE' && !operation) { sessions.delete(id); return json(response, 200, true); }
    if (method === 'GET' && operation === 'message') return json(response, 200, row.reply ? [row.reply] : []);
    if (method === 'POST' && operation) {
      const structured = action(await readJson(request));
      for (const stream of streams) stream.write('data: ' + JSON.stringify({
        type: 'message.part.updated', properties: { part: { sessionID: id, type: 'reasoning' } },
      }) + '\n\n');
      const complete = () => {
        if (!sessions.has(id)) return;
        row.reply = { info: { role: 'assistant', sessionID: id, time: { completed: Date.now() }, providerID, modelID, structured },
          parts: [] };
        row.busy = false;
        if (operation === 'message') json(response, 200, row.reply);
      };
      setTimeout(complete, 450);
      if (operation === 'prompt_async') { response.writeHead(204); response.end(); }
      return;
    }
    return json(response, 404, { error: 'Unknown QA operation.' });
  } catch {
    if (!response.headersSent) json(response, 422, { error: 'Rejected a request outside the deterministic QA contract.' });
    else response.end();
  }
});

server.listen(port, values.host, () => console.log('Deterministic QA vision provider listening on port ' + port));
