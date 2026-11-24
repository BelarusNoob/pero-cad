#!/usr/bin/env bash
set -euo pipefail

image="$1"
expected="$(node -p "require('./infra/opencode/package.json').dependencies['@opencode/cli']")"
actual="$(docker run --rm --pull never --network none "$image" opencode --version)"
if [[ "$actual" != "opencode v$expected" ]]; then
  echo "OpenCode runtime reported '$actual', expected 'opencode v$expected'." >&2
  exit 1
fi

export OPENCODE_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
container="$(docker run -d --pull never --network none -e OPENCODE_PASSWORD "$image")"
cleanup() {
  local status=$?
  if (( status != 0 )); then
    docker logs --tail 80 "$container" 2>&1 | node -e '
      const logs = require("node:fs").readFileSync(0, "utf8");
      process.stderr.write(logs.replaceAll(process.env.OPENCODE_PASSWORD, "[redacted]")
        .replace(/^.*server password.*$/gim, "[redacted]"));
    ' || true
  fi
  docker rm -fv "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker exec -i -e "PERO_EXPECTED_OPENCODE=$expected" "$container" node --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';

const url = 'http://127.0.0.1:4096';
const password = process.env.OPENCODE_PASSWORD;
const basic = (user, secret) => ({ authorization: 'Basic ' + Buffer.from(user + ':' + secret).toString('base64') });
const authorized = basic('opencode', password);
async function get(path, headers = authorized) {
  const response = await fetch(url + path, { headers, redirect: 'error', signal: AbortSignal.timeout(1500) });
  return { status: response.status, body: response.ok ? await response.json() : undefined };
}

let server;
let agents;
let configuration;
for (let attempt = 0; attempt < 35; attempt++) {
  try {
    [server, agents, configuration] = await Promise.all([get('/api/info'), get('/api/agent'), get('/api/config')]);
    if (server.status === 200 && configuration.status === 200 &&
        agents.body?.data?.some(agent => agent.id === 'pero-cad')) break;
  } catch {
    // The authenticated project API becomes ready after the listener starts.
  }
  await pause(1000);
}
assert.equal(server?.status, 200, 'The OpenCode V2 server did not start.');
assert.equal(server.body.version, process.env.PERO_EXPECTED_OPENCODE);
assert.equal(configuration?.status, 200, 'The OpenCode V2 configuration API is unavailable.');

const denied = await Promise.all([
  get('/api/info', {}),
  get('/api/info', basic('opencode', 'invalid-test-password')),
  get('/api/info', basic('invalid-test-user', password)),
]);
assert.deepEqual(denied.map(result => result.status), [401, 401, 401], 'Basic authentication did not protect the API.');

const agent = agents?.body?.data?.find(entry => entry.id === 'pero-cad');
assert.equal(agent?.mode, 'primary', 'The dedicated CAD agent did not load.');
for (const action of ['shell', 'read', 'edit', 'webfetch', 'websearch', 'subagent']) {
  const rule = agent.permissions.findLast(candidate => candidate.resource === '*' &&
    (candidate.action === action || candidate.action === '*'));
  assert.equal(rule?.effect, 'deny', 'The CAD agent grants an unexpected tool permission.');
}

const system = configuration.body.filter(entry => entry.type === 'document' &&
  entry.path === '/etc/opencode/opencode.json').map(entry => entry.info);
assert.ok(system.some(info => info.default_agent === 'pero-cad' && info.update === 'disable'),
  'The pinned system configuration did not load.');
const policies = system.flatMap(info => info.policies ?? []);
assert.deepEqual(policies.filter(rule => rule.action === 'provider.use').map(({ resource, effect }) => [resource, effect]),
  [['*', 'deny'], ['opencode', 'allow']], 'Another provider is enabled by the sidecar.');
for (const action of ['tool.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use']) {
  assert.deepEqual(policies.filter(rule => rule.action === action).map(({ resource, effect }) => [resource, effect]),
    [['*', 'deny']], 'The OpenCode V2 system policy grants a prohibited tool or integration.');
}

const catalog = await get('/api/model');
assert.equal(catalog.status, 200, 'The V2 model catalog route is unavailable.');
assert.ok(Array.isArray(catalog.body.data), 'The model catalog did not return the V2 response shape.');
assert.ok(catalog.body.data.every(model => model.providerID === 'opencode'), 'A forbidden provider appears in the catalog.');
console.log('OpenCode V2 foreground daemon, Basic auth, CAD agent and tool policy verified offline.');
NODE

logs="$(docker logs "$container" 2>&1)"
if [[ "$logs" == *"$OPENCODE_PASSWORD"* ]]; then
  echo "OpenCode logged the configured server password." >&2
  exit 1
fi
