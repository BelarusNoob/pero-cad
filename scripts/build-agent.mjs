#!/usr/bin/env node
/* agent:build — сборка дистрибутива агента.
 * Проверяет чистоту исходника (никаких сторонних сервисов, зашитых токенов,
 * PowerShell-pipe) и собирает agent/dist/bazis-ai-agent.js с вписанным
 * адресом сервера (адрес — НЕ секрет; токен не вписывается НИКОГДА).
 *
 * Дистрибутив пишется в Windows-1251: движок скриптов БАЗИС читает файлы
 * в ANSI-кодировке (как и оригинальный референс), UTF-8 там — кракозябры
 * в строках формы. Непокрытый символ — ошибка сборки, а не тихая порча. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(ROOT, 'agent/bazis-ai-agent.js'), 'utf8');

const fail = [];
if (/teril\.ru/.test(src)) fail.push('упоминание teril.ru');
if (/iex|Invoke-Expression|\birm /.test(src)) fail.push('PowerShell pipe');
if (/BAKED_TOKEN\s*=\s*['"][^'"]+['"]/.test(src)) fail.push('зашитый токен');
if (fail.length) {
  console.error('agent:build ОТКАЗ:', fail.join('; '));
  process.exit(1);
}

/** UTF-8 → cp1251: кириллица + типовая пунктуация; остальное — отказ. */
function toCp1251(text) {
  const bytes = [];
  const extra = {
    '\u0401': 0xa8, '\u0451': 0xb8, '\u2014': 0x97, '\u2013': 0x96, '\u2026': 0x85,
    '\u2039': 0x8b, '\u203a': 0x9b, '\u201e': 0x84, '\u201c': 0x93, '\u201d': 0x94,
    '\u2018': 0x91, '\u2019': 0x92, '\u2116': 0xb9, '\u00a0': 0xa0,
  };
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code <= 0xff) { bytes.push(code); continue; }
    if (extra[ch] !== undefined) { bytes.push(extra[ch]); continue; }
    // А-Я (U+0410..U+042F) -> 0xC0.., а-я (U+0430..U+044F) -> 0xE0..
    if (code >= 0x0410 && code <= 0x044f) {
      bytes.push(code >= 0x0430 ? code - 0x0430 + 0xe0 : code - 0x0410 + 0xc0);
      continue;
    }
    console.error(`agent:build ОТКАЗ: символ ${JSON.stringify(ch)} (U+${code.toString(16)}) не переводится в cp1251`);
    process.exit(1);
  }
  return Buffer.from(bytes);
}

const url = process.env.PUBLIC_API_URL ?? 'http://127.0.0.1:8787';
// Вписываем адрес сервера: раздача конфигурирует BAKED_URL.
const built = src.replace("var BAKED_URL = '';", `var BAKED_URL = ${JSON.stringify(url)};`);
mkdirSync(join(ROOT, 'agent/dist'), { recursive: true });
writeFileSync(join(ROOT, 'agent/dist/bazis-ai-agent.src.js'), built);
writeFileSync(join(ROOT, 'agent/dist/bazis-ai-agent.js'), toCp1251(built));
console.log(`agent:build готов: agent/dist/bazis-ai-agent.js (адрес ${url}, cp1251)`);
console.log('токен в файл НЕ вписывается: его вводит проектировщик в форме.');
