import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { build } from 'vite';
import { webkit } from 'playwright';

const assignment = { id: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002',
  projectName: 'Кухня', revision: { id: '00000000-0000-4000-8000-000000000003', number: 1 }, assignedAt: '2026-01-01T10:00:00.000Z' };
const identity = { key: 'a'.repeat(64), organization: { id: 'fixture', name: 'Тестовый цех' } };
const size = 4 * 1024 * 1024;
const marker = [0x50, 0x4b, 0x07, 0x08];
const svgPath = 'assembly/0/0.svg';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><text x="1" y="12">Проверка</text></svg>';

function bundle() {
  const glb = Buffer.alloc(size + 15, 0x55);
  glb.set(marker, size - 1);
  const paths = ['scene.json', 'model.glb', 'appearance.json', 'production-sheet.json', 'drawings/index.json', 'assembly/index.json', svgPath];
  const entries = Object.fromEntries(paths.map(path => [path, path === 'model.glb' ? glb : path === svgPath ? gzipSync(svg) : Buffer.from('{}')]));
  const manifest = { format: 'pero-assembly-v1', assignment, files: paths.map(path => ({
    path,
    mime: path === 'model.glb' ? 'model/gltf-binary' : path === svgPath ? 'application/gzip' : 'application/json',
    bytes: entries[path].length,
    chunkSha256: Array.from({ length: Math.ceil(entries[path].length / size) }, (_, index) =>
      createHash('sha256').update(entries[path].subarray(index * size, (index + 1) * size)).digest('hex')),
  })) };
  entries['manifest.json'] = Buffer.from(JSON.stringify(manifest));
  return Buffer.from(zipSync(entries, { level: 0 }));
}

const moduleId = 'virtual:offline-storage-webkit';
const script = `
import { readVerifiedOfflineBundle } from '/src/offline-assembly-bundle.ts';
import { readOfflineAssemblySvg } from '/src/assembly-offline-assets.ts';
import * as store from '/src/offline-assembly-storage.ts';
window.checkOfflineStorage = async ({ assignment, identity, size, svgPath }) => {
  const signal = new AbortController().signal;
  await store.setOfflineIdentity(identity);
  const lease = await store.claimOfflineSync(identity.key);
  let written = 0;
  try {
    const id = await store.startOfflinePackage(lease, assignment, signal);
    const response = await fetch('/bundle');
    const manifest = await readVerifiedOfflineBundle(response, assignment, signal, async (path, index, blob) => {
      await store.writeOfflineBlock(lease, id, path, index, blob);
      written++;
    });
    const before = await store.listOfflinePackages(identity.key);
    await store.promoteOfflinePackage(lease, id, manifest, signal);
    const [active] = await store.listOfflinePackages(identity.key);
    const blob = await store.readOfflineFile(active, 'model.glb', signal);
    const drawing = await readOfflineAssemblySvg(active, svgPath, signal);
    return { before: before.length, written, bytes: blob.size, type: blob.type,
      marker: Array.from(new Uint8Array(await blob.slice(size - 1, size + 3).arrayBuffer())),
      drawing: await drawing.text(), drawingType: drawing.type };
  } finally { await store.releaseOfflineSync(lease); }
};
`;

const output = await build({ configFile: false, logLevel: 'silent', root: fileURLToPath(new URL('../../../apps/web/', import.meta.url)),
  plugins: [{ name: 'offline-storage-webkit', resolveId(id) { return id === moduleId ? '\0offline-storage-webkit' : undefined; },
    load(id) { return id === '\0offline-storage-webkit' ? script : undefined; } }],
  build: { write: false, target: 'es2022', rollupOptions: { input: moduleId } } });
assert.ok(!Array.isArray(output) && 'output' in output);
const entry = output.output.find(asset => asset.type === 'chunk' && asset.isEntry);
assert.ok(entry);
const files = new Map(output.output.map(asset => [`/${asset.fileName}`, asset.type === 'chunk' ? asset.code : asset.source]));
const archive = bundle();
const server = createServer((request, response) => {
  if (request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<script type="module" src="/${entry.fileName}"></script>`);
    return;
  }
  if (request.url === '/bundle') {
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': archive.length,
      'X-Pero-Revision-Id': assignment.revision.id }).end(archive);
    return;
  }
  const asset = files.get(request.url);
  if (asset === undefined) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(asset);
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await webkit.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.checkOfflineStorage);
  assert.deepEqual(await page.evaluate(data => window.checkOfflineStorage(data), { assignment, identity, size, svgPath }),
    { before: 0, written: 8, bytes: size + 15, type: 'model/gltf-binary', marker, drawing: svg, drawingType: 'image/svg+xml' });
  console.log(JSON.stringify({ scenario: 'cad-offline-storage-webkit', browserVersion: browser.version(), stagedBlocks: 8,
    compressedAssemblySvg: true, status: 'passed' }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
