import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const deployment = new URL('./', import.meta.url);

test('Инсталлятор и systemd запускают staging watcher из закреплённого Node', () => {
  const service = readFileSync(new URL('pero-cad-staging-watch.service', deployment), 'utf8');
  assert.match(service, /ExecStart=\/opt\/pero-cad-staging\/runtime\/node-v22\.23\.5\/bin\/node \/opt\/pero-cad-staging\/deploy\/staging-watch\.mjs/u);
  const installer = readFileSync(new URL('install-staging.sh', deployment), 'utf8');
  for (const name of ['staging-watch.mjs', 'watch-contract.mjs', 'watch-runtime.mjs', 'watch-acceptance.mjs']) {
    assert.ok(installer.includes(name), 'Отсутствует ' + name);
  }
  assert.doesNotMatch(installer, /\b(?:staging_watch|watch)\.py\b/u);
});

test('Подключает фирменные шрифты из отдельного каталога staging только для чтения', () => {
  const installer = readFileSync(new URL('install-staging.sh', deployment), 'utf8');
  const compose = readFileSync(new URL('staging.compose.yaml', deployment), 'utf8');
  assert.match(installer, /install -d -m 750 -o root -g 1000 "\$root\/brand-fonts"/u);
  assert.match(compose, /^      BAZIS_WEB_BRAND_FONTS_ROOT: \/run\/pero-brand-fonts\s*$/mu);
  assert.match(compose, /^      - \.\/brand-fonts:\/run\/pero-brand-fonts:ro\s*$/mu);
});

test('Открывает для чтения только каталог обезличенного индекса на стенде CAD', () => {
  const compose = readFileSync(new URL('staging.compose.yaml', deployment), 'utf8');
  assert.ok(compose.includes('./knowledge:/run/pero-knowledge:ro'));
  assert.ok(compose.includes('PERO_CONSTRUCTION_INDEX: /run/pero-knowledge/index.json'));
  assert.ok(!readFileSync(new URL('compose.yaml', deployment), 'utf8').includes('pero-knowledge'));
});

test('Оба домена сжимают выдачу GLB и ZIP назначения в полных GET-ответах', () => {
  for (const name of ['edge.Caddyfile', 'staging-edge.Caddyfile']) {
    const config = readFileSync(new URL(name, deployment), 'utf8');
    const route = /@cad_transfer\s*\{([^}]+)\}/u.exec(config)?.[1] ?? '';
    assert.match(route, /^\s*method GET\s*$/mu, name);
    assert.match(route, /^\s*not header Range \*\s*$/mu, name);
    assert.ok(route.split(/\r?\n/u).some(line => line.trim() ===
      'path_regexp ^/api/web/(.+/glb|assembly/assignments/[^/]+/revisions/[^/]+/offline)$'), name);
    const responses = /encode @cad_transfer zstd gzip\s*\{\s*match\s*\{([^}]+)\}/u.exec(config)?.[1] ?? '';
    assert.match(responses, /^\s*status 200\s*$/mu, name);
    assert.deepEqual([...responses.matchAll(/^\s*header Content-Type (\S+)\s*$/gmu)].map(item => item[1]),
      ['model/gltf-binary*', 'application/zip*'], name);
  }
});

test('Ретранслятор OpenAI пропускает /v1/* только с секретом и выходит в туннель без запасного пути', () => {
  const read = name => readFileSync(new URL(name, deployment), 'utf8');
  const edge = read('openai-relay.Caddyfile');
  assert.match(edge, /^relay\.peromebel\.by \{$/mu);
  assert.ok(edge.includes('import /etc/caddy/pero-relay/keys.caddy'));
  assert.match(edge, /reverse_proxy @relay 127\.0\.0\.1:18080 \{[^}]*header_up -X-Pero-Relay-Key/u);
  // 404 закрывает route после проксирования, а не стоит где-то в сайте.
  assert.match(edge, /route \{[\s\S]*\n\t\trespond 404\n\t\}\n/u, 'Без секрета отвечают 404 все остальные запросы');
  // Без своего обработчика ошибок Caddy пишет ошибки 5xx в журнал на уровне ERROR со всеми заголовками запроса.
  assert.match(edge, /handle_errors \{\s*respond "" "\{err\.status_code\}"\s*\}/u, 'Секрет ретранслятора попал бы в журнал ошибок');
  assert.doesNotMatch(edge, /^\s*log\s/mu, 'Журнал доступа записал бы ключ и фотографии');
  const keys = read('openai-relay-keys.caddy.example');
  assert.match(keys, /header_regexp relay_key X-Pero-Relay-Key "\^\(<[^>]+>\|<[^>]+>\|<[^>]+>\)\$"$/mu);
  assert.match(keys, /^\s*path \/v1\/\*$/mu);
  const inner = read('openai-relay-inner.Caddyfile');
  for (const option of ['admin off', 'auto_https off', 'persist_config off', 'bind 127.0.0.1', 'reverse_proxy https://api.openai.com']) {
    assert.ok(inner.includes(option), option);
  }
  assert.doesNotMatch(inner, /^\s*log\s/mu);
  // После простоя первый запрос ждёт новый хендшейк WireGuard (повтор через 5 с), а не получает 502.
  assert.match(inner, /reverse_proxy https:\/\/api\.openai\.com \{[^}]*transport http \{\s*dial_timeout 20s\s*\}/u);
  const tunnel = read('pero-relay.conf.example');
  assert.match(tunnel, /^Table = off$/mu);
  assert.match(tunnel, /^PersistentKeepalive = 25$/mu, 'Без прогрева сессия туннеля устаревает за время простоя');
  assert.doesNotMatch(tunnel, /^\s*DNS\s*=/mu, 'DNS кабинета заменил бы резолвер VPS');
  // Один PostUp: wg-quick выполняет каждую такую строку, лишняя добавила бы ещё один маршрут.
  assert.equal((tunnel.match(/^\s*PostUp\s*=/gmu) ?? []).length, 1, 'Только один PostUp');
  assert.match(tunnel, /^PostUp = ip route replace default dev %i metric 100 table 358$/mu);
  // wg-quick выполняет PostDown после удаления устройства: маршрут уже снят ядром, а команда завершается ошибкой.
  assert.doesNotMatch(tunnel, /^\s*PostDown\s*=/mu, 'PostDown завершается с ошибкой после удаления устройства');
  const guard = read('pero-relay-guard.sh');
  assert.match(guard, /ip rule add pref 106 uidrange "\$uid-\$uid" lookup 358$/mu);
  assert.match(guard, /ip -6 rule add pref 106 uidrange "\$uid-\$uid" blackhole$/mu);
  assert.match(guard, /^\s*if \[ -e \/sys\/class\/net\/pero-relay \]; then\n\s*ip route replace default dev pero-relay metric 100 table 358\n\s*fi$/mu,
    'Служба, запущенная позже туннеля, возвращает его маршрут');
  assert.doesNotMatch(guard, /ip route flush/u, 'Flush снимает маршрут туннеля при перезапуске службы');
  assert.match(guard, /ip route del blackhole default metric 10000 table 358 2>\/dev\/null \|\| true$/mu);
  const blackhole = guard.indexOf('ip route replace blackhole default metric 10000 table 358');
  const rule = guard.indexOf('ip rule add pref 106');
  assert.ok(0 < blackhole && blackhole < rule, 'Blackhole появляется раньше правила для пользователя');
  assert.match(read('pero-relay-guard.service'), /^ExecStop=.*pero-relay-guard del$/mu);
  // Метка внутреннего пакета наследуется туннелем и вызывает петлю.
  for (const [name, text] of [['pero-relay-guard.sh', guard], ['pero-relay.conf.example', tunnel]]) {
    assert.doesNotMatch(text, /iptables|nft|fwmark|mark/iu, name);
  }
  const service = read('caddy-pero-relay.service');
  assert.match(service, /^User=pero-relay$/mu);
  assert.ok(service.includes('Requires=pero-relay-guard.service'));
  assert.ok(service.includes('/etc/caddy/pero-relay/inner.Caddyfile'));
  // Правило проверяется для самого пользователя: чужое uidrange с таблицей 358 не подходит.
  assert.match(service, /^ExecStartPre=.*uidrange \$\$\(id -u\)-\$\$\(id -u\) lookup 358"'$/mu, 'Без правила для пользователя служба запускается напрямую');
  assert.doesNotMatch(service, /uidrange \[/mu);
  assert.ok(read('pero-relay-guard.service').includes('ExecStart=/usr/local/sbin/pero-relay-guard add'));
  // Штатный wg-quick@.service не перезапускает туннель после сбоя при загрузке.
  const restart = read('wg-quick@pero-relay.restart.conf');
  assert.match(restart, /^\[Service\]$/mu);
  assert.match(restart, /^Restart=on-failure$/mu);
  assert.match(restart, /^RestartSec=10s$/mu);
});
