import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { embeddedArtifacts } from './view-pack.mjs';

// Сборка для проверки прототипа без Node.js, сервера и доступа к сети.
const root = fileURLToPath(new URL('.', import.meta.url));
const result = await build({
  configFile: false,
  root,
  publicDir: false,
  build: {
    write: false,
    target: 'es2022',
    cssCodeSplit: false,
    assetsInlineLimit: file => file.endsWith('.woff2') ? true : undefined,
    rollupOptions: {
      input: join(root, 'src/main.tsx'),
      output: { inlineDynamicImports: true, format: 'iife' },
    },
  },
});
const files = result.output;
const js = files.find((item) => item.type === 'chunk' && item.isEntry);
const css = files.find((item) => item.type === 'asset' && item.fileName.endsWith('.css'));
if (!js || !css || files.length !== 2) throw Error('Есть ресурсы, которые не встроены в HTML');
const html = await readFile(join(root, 'index.html'), 'utf8');
const icon = await readFile(join(root, 'src/app/ui/favicon.svg'));
const entry = '<script type="module" src="/src/main.tsx"></script>';
if (!html.includes(entry)) throw Error('Не найдена точка входа приложения');
const tag = '<script>' + js.code.replace(/<\/script/gi, '<\\/script') + '</script>';
const policy =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'\">";
const attachments = await embeddedArtifacts(process.argv.slice(2));
const portable = html
  .replace('./src/app/ui/favicon.svg?no-inline', 'data:image/svg+xml;base64,' + icon.toString('base64'))
  .replace('</head>', () => policy + '<style>' + css.source + '</style></head>')
  .replace(entry, () => attachments + tag);
await mkdir(join(root, 'dist'), { recursive: true });
await writeFile(join(root, 'dist', 'pero-studio.html'), portable);
console.log('Готово: apps/frontend/dist/pero-studio.html');
