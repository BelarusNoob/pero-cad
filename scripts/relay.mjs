/* Файловый HTTP-релей для агента в БАЗИС 2018.
 *
 * Встроенный node Базиса не умеет ни асинхронную сеть из обработчиков формы
 * (запросы не уходят), ни скрытые дочерние процессы (spawnSync всегда
 * показывает консоль -- windowsHide игнорируется). Поэтому агент ходит в
 * сеть через ФАЙЛЫ: кладёт req-<id>.json -- релей выполняет обычный
 * асинхронный HTTP и кладёт res-<id>.json. Агент крутит файловый опрос --
 * ни одного дочернего процесса, ни одного окна.
 *
 * Запуск: node scripts/relay.mjs  (живёт рядом с API/worker)
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

const DIR = 'C:/ProgramData/BazisAI/relay';
const TARGET = process.env.BAZIS_RELAY_TARGET || 'http://127.0.0.1:8787';

fs.mkdirSync(DIR, { recursive: true });

function handle(file) {
  const full = path.join(DIR, file);
  let req;
  try { req = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { return; } // ещё пишется: пересканируем
  try { fs.unlinkSync(full); } catch {}
  if (!req || !req.id || !req.method || !req.path) return;

  const url = new URL(TARGET + req.path);
  const mod = url.protocol === 'https:' ? https : http;
  const payload = req.body !== undefined ? JSON.stringify(req.body) : null;
  const headers = { ...(req.headers || {}) };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  const r = mod.request(
    { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (text) { try { body = JSON.parse(text); } catch { body = text; } }
        try { fs.writeFileSync(path.join(DIR, 'res-' + req.id + '.json'), JSON.stringify({ status: res.statusCode, body })); } catch {}
      });
    });
  r.setTimeout(req.timeoutMs || 30000, () => r.destroy(new Error('timeout')));
  r.on('error', (e) => {
    try { fs.writeFileSync(path.join(DIR, 'res-' + req.id + '.json'), JSON.stringify({ status: 0, error: e.message })); } catch {}
  });
  if (payload !== null) r.write(payload);
  r.end();
}

// fs.watch может сработать ДО конца записи файла: ненайденный JSON просто
// останется лежать, подберётся пересканированием.
fs.watch(DIR, (_ev, file) => { if (file && file.startsWith('req-')) handle(file); });
setInterval(() => {
  for (const f of fs.readdirSync(DIR)) if (f.startsWith('req-')) handle(f);
}, 250);

console.log('BAZIS AI relay: ' + DIR + ' -> ' + TARGET);
