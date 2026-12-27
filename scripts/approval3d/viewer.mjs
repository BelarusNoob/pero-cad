import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

async function bundle() {
  const license = await readFile(new URL('../LICENSE', import.meta.resolve('three')), 'utf8');
  const { outputFiles } = await build({
    banner: { js: `/*\n${license.trim()}\n*/` },
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `import { renderViewer } from './viewer-browser.mjs';
        const scene = JSON.parse(document.querySelector('#scene').textContent);
        document.title = scene.name + ' — PERO';
        renderViewer(scene, document.querySelector('main'));`,
    },
    bundle: true,
    format: 'iife',
    target: 'es2022',
    charset: 'utf8',
    minify: true,
    outfile: 'viewer.js',
    write: false,
  });
  const js = outputFiles.find(file => file.path.endsWith('.js')).text.replaceAll('\r\n', '\n');
  const css = outputFiles.find(file => file.path.endsWith('.css')).text;
  return { js, css, hash: createHash('sha256').update(js).digest('base64') };
}

let assets;

/** Один файл для локального просмотра. Задание не попадает в код, стили или разметку. */
export async function makeHtml(scene) {
  const { js, css, hash } = await (assets ??= bundle());
  const data = JSON.stringify(scene).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'">
<title>PERO</title>
<style>html,body,main{height:100%;margin:0}${css}</style>
</head>
<body>
<main><noscript>Включите JavaScript для просмотра модели.</noscript></main>
<script type="application/json" id="scene">${data}</script>
<script>${js}</script>
</body>
</html>`;
}
