import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createFakeProvider } from './fake-provider.mjs';
import { designPrompt, editPrompt, wardrobeSketch } from './fixtures.mjs';

async function withFixture(work) {
  const server = createFakeProvider().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = path => fetch(base + path);
  const post = (path, body) => fetch(base + path, {
    method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  try {
    await work({ get, post, remove: path => fetch(base + path, { method: 'DELETE' }) });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function session(api) {
  const response = await api.post('/api/session', {
    title: 'QA', model: { providerID: 'opencode', id: 'qa-vision' },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'tool.use', resource: '*', effect: 'deny' }],
  });
  assert.equal(response.status, 200);
  return (await response.json()).data.id;
}

function prompt(text, name, leaves) {
  const tools = [{ name, description: 'Запрошенная операция CAD', parameters: { type: 'object' } }];
  return {
    text: text + '\nPEROCAD_TOOL_CONTRACT: ' + JSON.stringify(tools),
    files: leaves ? [{ name: 'reference-1.png', source: { type: 'inline' },
      uri: 'data:image/png;base64,' + wardrobeSketch(leaves).toString('base64') }] : [],
  };
}

test('V2 fixture has a real PNG-dependent outcome after the prompt and advertises no V1 API', async () => {
  await withFixture(async api => {
    const noLegacy = await api.get('/config/providers');
    assert.equal(noLegacy.status, 404);
    await noLegacy.body.cancel();
    assert.equal((await (await api.get('/api/info')).json()).version, '2.4.1');
    const model = (await (await api.get('/api/model?types=chat')).json()).data[0];
    assert.equal(model.status, 'active');
    assert.equal(model.enabled, true);
    assert.equal(model.cost[0].input, 0);
    assert.equal(model.cost[0].output, 0);
    assert.ok(model.capabilities.input.includes('image'));

    for (const leaves of [2, 3]) {
      const id = await session(api);
      const endpoint = '/api/session/' + id;
      const messages = endpoint + '/message?order=desc&limit=1&type=assistant';
      assert.deepEqual((await (await api.get(messages)).json()).data, []);
      const noImage = await api.post(endpoint + '/prompt', prompt(designPrompt, 'furniture_read_reference'));
      assert.equal(noImage.status, 422);
      await noImage.body.cancel();
      assert.deepEqual((await (await api.get(messages)).json()).data, []);
      const events = (await api.get('/api/event')).text();
      assert.equal((await api.post(endpoint + '/prompt', prompt(designPrompt, 'furniture_read_reference', leaves))).status, 200);
      assert.equal((await api.post('/api/experimental/session/' + id + '/wait')).status, 204);
      const reply = (await (await api.get(messages)).json()).data[0];
      assert.deepEqual(reply.model, { providerID: 'opencode', id: 'qa-vision' });
      assert.ok(reply.time.completed > 0 && reply.type === 'assistant' && reply.finish === 'stop');
      const body = JSON.parse(reply.content[0].text);
      assert.equal(body.name, 'furniture_read_reference');
      assert.equal(body.arguments.doors, leaves);
      assert.match(await events, /session\.execution\.succeeded/u);
      assert.equal((await api.remove(endpoint)).status, 204);
    }
  });
});

test('V2 fixture returns a typed edit containing both changes', async () => {
  await withFixture(async api => {
    const id = await session(api);
    const endpoint = '/api/session/' + id;
    const reply = await api.post(endpoint + '/prompt', prompt(editPrompt, 'furniture_edit_objects'));
    assert.equal(reply.status, 200);
    assert.ok((await reply.json()).data.id);
    await api.post('/api/experimental/session/' + id + '/wait');
    const { data } = await (await api.get(endpoint + '/message?limit=1&order=desc&type=assistant')).json();
    const edit = JSON.parse(data[0].content[0].text);
    assert.deepEqual(edit, { name: 'furniture_edit_objects', arguments: { operations: [
      { action: 'setParameters', target: { kind: 'module', id: 'wardrobe' }, params: { width: 800, shelves: 2 } },
    ] } });
    assert.equal((await api.remove(endpoint)).status, 204);
  });
});
