import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const database = 'pero-offline-assembly-v1';
const now = Date.parse('2026-03-31T12:15:00Z');
const key = 'b'.repeat(64);
const uuid = value => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const assignment = (id, number) => ({ id: uuid(id), projectId: uuid(id + 10), projectName: 'Кухня',
  revision: { id: uuid(id * 10 + number + 20), number }, assignedAt: '2025-12-01T10:00:00Z' });
const first = assignment(1, 1);
const renewed = assignment(1, 2);
const expired = assignment(2, 1);
const path = 'scene.json';
const manifest = target => ({ format: 'pero-assembly-v1', assignment: target,
  files: [{ path, mime: 'application/json', bytes: 2, chunkSha256: ['a'.repeat(64)] }] });

async function seedV2({ database, key, initial, expired, pending, endedAt, openedAt, leaseExpiresAt }) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 2);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('identity');
      database.createObjectStore('lease');
      const packages = database.createObjectStore('packages', { keyPath: ['accountKey', 'manifest.assignment.id'] });
      packages.createIndex('account', 'accountKey');
      packages.createIndex('packageId', 'id', { unique: true });
      const blocks = database.createObjectStore('blocks', { keyPath: ['packageId', 'path', 'index'] });
      blocks.createIndex('packageId', 'packageId');
      blocks.createIndex('file', ['packageId', 'path']);
      const feedback = database.createObjectStore('feedback', { keyPath: 'operationId' });
      feedback.createIndex('target', ['assignmentId', 'revisionId']);
      feedback.createIndex('state', 'state');
    };
    request.onsuccess = () => resolve(request.result);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['identity', 'lease', 'packages', 'blocks', 'feedback'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.objectStore('identity').put({ generation: 'v2', identity: { key, organization: { id: 'legacy', name: 'Сборка' } } }, 'current');
      tx.objectStore('lease').put({ id: 'lease-v2', staged: 'legacy-staged', expiresAt: leaseExpiresAt, generation: 'v2', accountKey: key }, 'current');
      tx.objectStore('packages').put({ id: 'v2-opened', accountKey: key, manifest: initial, downloadedAt: 1, lastOpenedAt: openedAt });
      tx.objectStore('packages').put({ id: 'v2-expired', accountKey: key, manifest: expired, downloadedAt: endedAt });
      for (const packageId of ['v2-opened', 'v2-expired', 'legacy-staged']) {
        tx.objectStore('blocks').put({ packageId, path: 'scene.json', index: 0, blob: new Blob(['{}']) });
      }
      tx.objectStore('feedback').put(pending);
    });
  } finally { db.close(); }
}

async function previewServer() {
  const probe = 'virtual:retention-probe';
  const bundle = await build({
    configFile: false, logLevel: 'silent', root: fileURLToPath(new URL('../../../apps/web/', import.meta.url)),
    plugins: [{ name: 'retention-probe', resolveId(id) { return id === probe ? '\0retention-probe' : undefined; },
      load(id) { return id === '\0retention-probe' ? `import * as storage from '/src/offline-assembly-storage.ts'; window.retention = storage;` : undefined; } }],
    build: { write: false, target: 'es2022', rollupOptions: { input: probe } },
  });
  assert.ok(!Array.isArray(bundle) && 'output' in bundle);
  const entry = bundle.output.find(asset => asset.type === 'chunk' && asset.isEntry);
  assert.ok(entry);
  const files = new Map(bundle.output.map(asset => [`/${asset.fileName}`, asset.type === 'chunk' ? asset.code : asset.source]));
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<script type="module" src="/${entry.fileName}"></script>`);
      return;
    }
    const content = files.get(path);
    if (content === undefined) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(content);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

export async function assertOfflineRetentionMigration(browser) {
  const server = await previewServer();
  let context;
  try {
    context = await browser.newContext();
    await context.addInitScript(value => { Date.now = () => value; }, now);
    const page = await context.newPage();
    const secondTab = await context.newPage();
    const storageErrors = [];
    secondTab.on('pageerror', failure => storageErrors.push(failure.message));
    const address = `http://127.0.0.1:${server.address().port}/`;
    await Promise.all([page.goto(address), secondTab.goto(address)]);
    await Promise.all([page.waitForFunction(() => window.retention), secondTab.waitForFunction(() => window.retention)]);

    const openedAt = Date.parse('2026-01-15T12:15:00Z');
    const operationId = uuid(100);
    const pending = { assignmentId: first.id, revisionId: first.revision.id, operationId,
      kind: 'comment', text: 'Проверить крепление', queuedAt: openedAt, state: 'pending' };
    await page.evaluate(seedV2, { database, key, initial: manifest(first), expired: manifest(expired), pending,
      endedAt: Date.parse('2025-12-31T12:15:00Z'), openedAt, leaseExpiresAt: now + 90_000 });

    await context.setOffline(true);
    const migrated = await page.evaluate(key => window.retention.readOfflineCache(key), key);
    assert.deepEqual(migrated.suppressed, [{ assignmentId: expired.id, revisionId: expired.revision.id, reason: 'expired' }]);
    assert.equal(migrated.packages.length, 1);
    const [opened] = migrated.packages;
    const version = await page.evaluate(name => new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => { const db = request.result; resolve(db.version); db.close(); };
    }), database);
    assert.equal(version, 3);

    const result = await secondTab.evaluate(async ({ key, opened, manifest, renewed, first, expired, path, pending }) => {
      const store = window.retention;
      const signal = new AbortController().signal;
      const transaction = IDBDatabase.prototype.transaction;
      async function cancelAt(phase, perform) {
        const controller = new AbortController();
        const reason = new DOMException('Проверочная отмена', 'AbortError');
        const cancel = () => controller.abort(reason);
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          if (phase === 'start') queueMicrotask(cancel);
          else tx.addEventListener(phase, cancel, { once: true });
          return tx;
        };
        try {
          return await perform(controller.signal).then(
            value => ({ value, aborted: controller.signal.aborted }),
            error => ({ message: error.message, name: error.name, sameReason: error === reason, aborted: controller.signal.aborted }),
          );
        } finally { IDBDatabase.prototype.transaction = transaction; }
      }
      const cache = () => store.readOfflineCache(key);
      const feedback = await store.readOfflineAssemblyFeedback(key, pending, signal);
      await store.readOfflineFile(opened, path, signal);
      const readTime = (await cache()).packages[0].lastOpenedAt;
      await store.touchOfflinePackage(opened, signal);
      const touchedTime = (await cache()).packages[0].lastOpenedAt;
      let lease = await store.claimOfflineSync(key);
      if (!lease) throw new Error('Временная загрузка из v2 заблокировала новую сессию.');
      const afterCommit = await cancelAt('complete', lateSignal => store.startOfflinePackage(lease, first, lateSignal));
      const stale = afterCommit.value;
      if (!stale) throw new Error('Первая проверенная редакция отсутствует.');
      const beforeCommit = await cancelAt('start', earlySignal => store.startOfflinePackage(lease, renewed, earlySignal));
      await store.writeOfflineBlock(lease, stale, path, 0, new Blob(['{}']));
      await store.removeOfflinePackage(opened);
      const removed = await cache();
      await store.requestOfflinePackage(key, first.id, first.revision.id);
      const staleRejected = await store.promoteOfflinePackage(lease, stale, opened.manifest, signal).then(() => false, () => true);
      const expiredLease = await store.renewOfflineSync(lease).then(() => false, () => true);
      await store.releaseOfflineSync(lease);

      lease = await store.claimOfflineSync(key);
      const expiredBlocked = await store.startOfflinePackage(lease, expired, signal) === undefined;
      const restored = await store.startOfflinePackage(lease, first, signal);
      if (!restored) throw new Error('Повторная загрузка не сняла отметку удаления.');
      await store.writeOfflineBlock(lease, restored, path, 0, new Blob(['{}']));
      await store.promoteOfflinePackage(lease, restored, opened.manifest, signal);
      const [old] = (await cache()).packages;
      await store.touchOfflinePackage(old, signal);
      const next = await store.startOfflinePackage(lease, renewed, signal);
      if (!next) throw new Error('Новая редакция не начала загрузку.');
      const duringUpdate = (await cache()).packages[0].id;
      await store.writeOfflineBlock(lease, next, path, 0, new Blob(['{}']));
      await store.promoteOfflinePackage(lease, next, manifest, signal);
      const [active] = (await cache()).packages;
      await store.reconcileOfflinePackages(lease, new Map(), signal);
      const afterRevoke = await cache();
      const revokedRejected = await store.readOfflineFile(active, path, signal).then(() => false, () => true);
      const finalFeedback = await store.readOfflineAssemblyFeedback(key, pending, signal);
      await store.setOfflineIdentity({ key: 'c'.repeat(64), organization: { id: 'смена', name: 'Другой цех' } });
      const changedOwner = await cancelAt('abort', staleSignal => store.startOfflinePackage(lease, first, staleSignal));
      await store.releaseOfflineSync(lease);
      return { feedback, finalFeedback, readTime, touchedTime, removed, expiredBlocked, staleRejected, expiredLease,
        restored, duringUpdate, active, afterRevoke, revokedRejected, afterCommit, beforeCommit, changedOwner };
    }, { key, opened, manifest: manifest(renewed), renewed, first, expired, path, pending });

    assert.deepEqual(result.feedback, [pending]);
    assert.deepEqual(result.finalFeedback, [pending]);
    assert.equal(result.readTime, openedAt);
    assert.equal(result.touchedTime, now);
    assert.deepEqual(result.removed.packages, []);
    assert.ok(result.removed.suppressed.some(row => row.assignmentId === first.id && row.reason === 'manual'));
    assert.equal(result.staleRejected, true);
    assert.equal(result.expiredLease, true);
    assert.equal(result.expiredBlocked, true);
    assert.equal(result.duringUpdate, result.restored);
    assert.equal(result.active.manifest.assignment.revision.id, renewed.revision.id);
    assert.equal(result.active.lastOpenedAt, undefined);
    assert.deepEqual(result.afterRevoke, { packages: [], suppressed: [] });
    assert.equal(result.revokedRejected, true);
    assert.equal(result.afterCommit.aborted, true);
    assert.ok(result.afterCommit.value);
    assert.deepEqual(storageErrors, []);
    assert.deepEqual(result.beforeCommit, { message: 'Проверочная отмена', name: 'AbortError', sameReason: true, aborted: true });
    assert.deepEqual(result.changedOwner, { message: 'Сеанс локального комплекта завершён.', name: 'AbortError', sameReason: false, aborted: true });
    return { scenario: 'cad-retention-migration', status: 'passed', from: 2, to: version, offlineExpiry: true,
      feedbackPreserved: true, explicitOpen: true, sameRevisionRetry: true, replacementAtomic: true, revokeCleanup: true,
      transactionAbortRace: true };
  } finally {
    await context?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined });
  try { console.log(JSON.stringify(await assertOfflineRetentionMigration(browser))); }
  finally { await browser.close(); }
}
