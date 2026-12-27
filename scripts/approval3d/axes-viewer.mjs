import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const digest = text => createHash('sha256').update(text).digest('base64');

async function bundle() {
  const license = await readFile(new URL('../LICENSE', import.meta.resolve('three')), 'utf8');
  const { outputFiles } = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ['axes-browser.mjs'],
    banner: { js: `/*\n${license.trim()}\n*/` },
    bundle: true,
    format: 'iife',
    target: 'es2022',
    charset: 'utf8',
    minify: true,
    outfile: 'axes.js',
    write: false,
  });
  const source = ext => outputFiles.find(file => file.path.endsWith(ext)).text.replaceAll('\r\n', '\n');
  const js = source('.js'), css = source('.css');
  return { js, css, csp: `default-src 'none'; script-src 'sha256-${digest(js)}'; style-src 'sha256-${digest(css)}'; base-uri 'none'; form-action 'none'` };
}

let assets;

// В автономный документ из протокола попадает только сводка. Снимки и журналы остаются у оператора.
function sourceSummary({ nativeSource, coverage }) {
  const { side, comparison, confirmedGroups, original } = nativeSource ?? {};
  const keys = ['usedPanels', 'usedAxes', 'crossings', 'touches', 'uncertain', 'missed'];
  const counts = Object.fromEntries(keys.map(key => [key, original?.[key]]));
  if (coverage !== 'partial' || !['reference', 'candidate'].includes(side)
    || !['matched', 'different', 'incomplete'].includes(comparison)
    || ![confirmedGroups, ...Object.values(counts)].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Некорректная сводка протокола повторного открытия');
  }
  return { side, comparison, confirmedGroups, original: counts };
}

/** Локальная карта по результату projectApprovalAxes. Имена и пути из CLI в неё не входят. */
export async function makeAxesHtml({ sha256, projection }) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Некорректный SHA-256 исходника');
  if (projection.panels.length > 20000 || projection.axes.length > 20000 || projection.hits.length > 25000) {
    throw new Error('Превышен предел числа элементов карты');
  }
  const json = JSON.stringify(Object.hasOwn(projection, 'nativeSource')
    ? { ...projection, nativeSource: sourceSummary(projection) }
    : projection);
  if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new Error('Превышен предел размера данных карты');
  const data = `{"sha256":"${sha256}","projection":${json.replaceAll('<', '\\u003c')}}`;
  const { js, css, csp } = await (assets ??= bundle());
  const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Оси крепежа — PERO</title>
<style>${css}</style>
</head>
<body>
<main><noscript>Для просмотра карты включите JavaScript.</noscript></main>
<script type="application/json" id="data">${data}</script>
<script>${js}</script>
</body>
</html>`;
  if (Buffer.byteLength(html) > 10 * 1024 * 1024) throw new Error('Превышен предел размера HTML');
  return html;
}
