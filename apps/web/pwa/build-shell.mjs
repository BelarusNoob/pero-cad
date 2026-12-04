import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import brandFontManifest from './brand-fonts.json' with { type: 'json' };

export const publicShellAssets = Object.freeze([
  'manifest.webmanifest',
  'assets/pero-pwa-v2-favicon.svg',
  'assets/pero-pwa-v2-192.png',
  'assets/pero-pwa-v2-512.png',
  'assets/pero-pwa-v2-maskable.png',
  'assets/pero-pwa-v2-apple.png',
]);

const hashedFrontendFile = /^assets\/[a-zA-Z0-9._-]+-[a-zA-Z0-9_-]{8,}\.(?:js|mjs|css|woff2?|ttf|otf)$/u;
const brandFontFile = /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]{8,}\.woff2$/u;

const optionalFonts = new Map(brandFontManifest.map(({ file, bytes, sha256 }) => {
  if (!brandFontFile.test(file) || !Number.isSafeInteger(bytes) || bytes <= 0 || !/^[0-9a-f]{64}$/u.test(sha256))
    throw new Error('В описании фирменных шрифтов PERO указан неверный файл.');
  const path = '/assets/' + file;
  return [path, { path, bytes, integrity: 'sha256-' + Buffer.from(sha256, 'hex').toString('base64') }];
}));
if (optionalFonts.size !== brandFontManifest.length) throw new Error('Файл фирменного шрифта PERO указан дважды.');
const fonts = [...optionalFonts.keys()].sort().map(path => optionalFonts.get(path));

const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);

export function buildPwaShell(worker, publicFiles, bundle) {
  const index = bundle['index.html'];
  if (index?.type !== 'asset') throw new Error('В сборке офлайн-оболочки отсутствует index.html.');
  const assets = new Map([['/', index.source]]);
  for (const filename of publicShellAssets) {
    const bytes = publicFiles.get(filename);
    if (bytes === undefined) throw new Error(`В сборке офлайн-оболочки отсутствует ${filename}.`);
    assets.set('/' + filename, bytes);
  }
  for (const filename of Object.keys(bundle)) {
    if (!hashedFrontendFile.test(filename) || optionalFonts.has('/' + filename)) continue;
    const output = bundle[filename];
    assets.set('/' + filename, output.type === 'chunk' ? output.code : output.source);
  }
  const files = [...assets.keys()].sort().map(path => ({
    path, integrity: 'sha256-' + hash(assets.get(path), 'base64'),
  }));
  const fontRevision = hash(JSON.stringify(fonts));
  const revision = hash(JSON.stringify([hash(worker), files, fontRevision]));
  const code = `const PERO_SHELL = ${JSON.stringify({ revision, files, fonts, fontRevision })};\n${worker}`;
  return { revision, files, code };
}

export function pwaShellPlugin() {
  let root, publicDir;
  return {
    name: 'pero-pwa-shell',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      if (config.base !== '/' || !config.publicDir)
        throw new Error('Оболочка PERO собирается для корня сайта с публичными ресурсами.');
      root = config.root;
      publicDir = config.publicDir;
    },
    generateBundle: {
      order: 'post',
      async handler(_output, bundle) {
        const [worker, publicFiles] = await Promise.all([
          readFile(join(root, 'pwa', 'shell-worker.js'), 'utf8'),
          Promise.all(publicShellAssets.map(async name => [name, await readFile(join(publicDir, name))])),
        ]);
        const { code } = buildPwaShell(worker, new Map(publicFiles), bundle);
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: code });
      },
    },
  };
}
