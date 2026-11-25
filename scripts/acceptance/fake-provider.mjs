import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout } from 'node:timers';
import { designPrompt, wardrobeReferences, wardrobeSketchGeometry } from './fixtures.mjs';

const modelID = 'qa-vision', providerID = 'opencode';
const marker = 'PEROCAD_TOOL_CONTRACT: ';
const location = { directory: '/workspace' };
const perception = 'furniture_perceive_casework';

function fixturePerception(text, files) {
  assert.ok(text.includes(designPrompt), 'Only the synthetic create brief is accepted by this provider.');
  assert.ok(files.length >= 3, 'The source set must include the drawing, finish and specification.');
  const images = files.map((file, index) => {
    const match = /^data:(image\/(?:png|jpeg));base64,([a-z\d+/=]+)$/iu.exec(file.uri ?? '');
    assert.ok(match && file.source?.type === 'inline', 'Expected an actual attached raster.');
    const [, mime, base64] = match;
    assert.equal(file.name, 'reference-' + (index + 1) + (mime === 'image/png' ? '.png' : '.jpg'));
    return Buffer.from(base64, 'base64');
  });
  const drawing = wardrobeSketchGeometry(images[0]);
  const expected = wardrobeReferences(drawing.count, images.length);
  assert.ok(images.every((image, index) => image.equals(expected[index].buffer)),
    'Every original synthetic reference must arrive in its uploaded order.');
  return { name: perception, arguments: {
    visualImage: 1,
    sources: images.map((_, index) => ({ image: index + 1, role: index === 0 ? 'drawing' : index === images.length - 1 ? 'specification' : 'detail' })),
    blocks: [{ id: 'wardrobe', name: 'Шкаф по эскизу', kind: 'cabinet', bbox: drawing.bbox,
      dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
      faces: [{ kind: 'door', bbox: drawing.faces, count: drawing.count, repeat: 'x' }],
    }],
    accessories: [], finishes: { body: 'Белая ЛДСП 16 мм', front: 'МДФ Антрацит 18 мм' },
    inventory: { shelves: 1, drawers: 0, flaps: 0 },
  } };
}

function action(body) {
  assert.equal(typeof body.text, 'string');
  assert.ok(body.files === undefined || Array.isArray(body.files));
  const lines = body.text.trimEnd().split('\n');
  const wire = lines.pop();
  assert.ok(wire?.startsWith(marker), 'No typed CAD tool contract.');
  const tools = JSON.parse(wire.slice(marker.length));
  assert.ok(Array.isArray(tools) && tools.length === 1 && tools[0].name === perception &&
    typeof tools[0].parameters === 'object' && tools[0].parameters !== null, 'The fixture only supplies the selected perception tool.');
  return fixturePerception(lines.join('\n'), body.files ?? []);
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
