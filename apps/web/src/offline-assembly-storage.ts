import { offlineChunkBytes, type OfflineIdentity, type OfflineManifest, type OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract';
import { feedbackTextLimit } from '../../../packages/web-model/src/assembly-feedback-contract';
import type { AssemblyFeedbackTarget, AssemblyFeedbackValue, QueuedAssemblyFeedback } from './assembly-feedback-sync';

const database = 'pero-offline-assembly-v1';
const current = 'current';
const ttl = 180_000;
const tables = ['identity', 'lease', 'packages', 'blocks', 'feedback'] as const;
const keyPattern = /^[a-f0-9]{64}$/u;
const feedbackLimit = 200;
const invalidOwner = () => new DOMException('Сеанс локального комплекта завершён.', 'AbortError');

type Owner = { generation: string; identity: OfflineIdentity };
type OfflineLease = { id: string; accountKey: string; generation: string };
type LeaseRow = OfflineLease & { expiresAt: number; staged?: string };
type Block = { packageId: string; path: string; index: number; blob: Blob };
type Stores = Record<typeof tables[number], IDBObjectStore>;
type Read = <T>(request: IDBRequest<T>, result: (value: T) => void) => void;

const listeners = new Set<() => void>();
let changes: BroadcastChannel | undefined;

function notify() { for (const listener of listeners) listener(); }

export function watchOfflineStorage(listener: () => void) {
  listeners.add(listener);
  if (!changes && typeof BroadcastChannel !== 'undefined') {
    try { changes = new BroadcastChannel(database); changes.onmessage = notify; } catch { /* Хранилище продолжает работать в этой вкладке. */ }
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { changes?.close(); changes = undefined; }
  };
}

function publish() {
  notify();
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = changes ?? new BroadcastChannel(database);
    try { channel.postMessage('changed'); } finally { if (channel !== changes) channel.close(); }
  } catch { /* Указатель уже обновлён в IndexedDB. */ }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 2);
    request.onupgradeneeded = event => {
      const db = request.result;
      if (event.oldVersion === 0) {
        db.createObjectStore('identity');
        db.createObjectStore('lease');
        const packages = db.createObjectStore('packages', { keyPath: ['accountKey', 'manifest.assignment.id'] });
        packages.createIndex('account', 'accountKey');
        packages.createIndex('packageId', 'id', { unique: true });
        const blocks = db.createObjectStore('blocks', { keyPath: ['packageId', 'path', 'index'] });
        blocks.createIndex('packageId', 'packageId');
        blocks.createIndex('file', ['packageId', 'path']);
      }
      const feedback = db.createObjectStore('feedback', { keyPath: 'operationId' });
      feedback.createIndex('target', ['assignmentId', 'revisionId']);
      feedback.createIndex('state', 'state');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(mode: IDBTransactionMode, work: (stores: Stores, read: Read, result: (value: T) => void) => void,
  signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const db = await openDb();
  try {
    signal?.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(tables, mode);
      const stores = Object.fromEntries(tables.map(table => [table, tx.objectStore(table)])) as Stores;
      let output: T;
      let failure: unknown;
      const cancel = () => fail(signal?.reason ?? invalidOwner());
      const clean = () => signal?.removeEventListener('abort', cancel);
      tx.oncomplete = () => { clean(); resolve(output); };
      tx.onabort = () => { clean(); reject(failure ?? tx.error ?? invalidOwner()); };
      signal?.addEventListener('abort', cancel, { once: true });
      function fail(error: unknown) { failure = error; tx.abort(); }
      const read: Read = (request, apply) => {
        request.onsuccess = () => { try { apply(request.result); } catch (error) { fail(error); } };
      };
      try { work(stores, read, value => { output = value; }); } catch (error) { fail(error); }
    });
  } finally { db.close(); }
}

const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');

function removeBlocks(stores: Stores, read: Read, packageId: string) {
  read(stores.blocks.index('packageId').openKeyCursor(packageId), cursor => {
    if (!cursor) return;
    stores.blocks.delete(cursor.primaryKey);
    cursor.continue();
  });
}

function forgetOwner(stores: Stores) {
  stores.packages.clear();
  stores.blocks.clear();
  stores.lease.clear();
  stores.feedback.clear();
  stores.identity.delete(current);
}

export async function readOfflineIdentity(): Promise<OfflineIdentity | undefined> {
  if (typeof indexedDB === 'undefined') return;
  return transaction<OfflineIdentity | undefined>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => done(owner?.identity));
  });
}

export async function setOfflineIdentity(identity?: OfflineIdentity): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (identity && (!keyPattern.test(identity.key) || !identity.organization?.id || !identity.organization.name)) throw invalidOwner();
  const next = identity && { key: identity.key, organization: { id: identity.organization.id, name: identity.organization.name } };
  const changed = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (next && owner?.identity.key === next.key && owner.identity.organization.id === next.organization.id) {
        if (owner.identity.organization.name === next.organization.name) { done(false); return; }
        stores.identity.put({ generation: owner.generation, identity: next }, current);
      } else {
        forgetOwner(stores);
        if (next) stores.identity.put({ generation: token(), identity: next }, current);
      }
      done(true);
    });
  });
  if (changed) publish();
}

export async function listOfflinePackages(accountKey: string): Promise<OfflinePackageRecord[]> {
  if (typeof indexedDB === 'undefined' || !keyPattern.test(accountKey)) return [];
  return transaction<OfflinePackageRecord[]>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) { done([]); return; }
      read<OfflinePackageRecord[]>(stores.packages.index('account').getAll(accountKey), done);
    });
  });
}

const feedbackTargetKey = ({ assignmentId, revisionId }: AssemblyFeedbackTarget) => [assignmentId, revisionId];

export function readOfflineAssemblyFeedback(accountKey: string, target: AssemblyFeedbackTarget, signal: AbortSignal) {
  return transaction<QueuedAssemblyFeedback[]>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) { done([]); return; }
      read<QueuedAssemblyFeedback[]>(stores.feedback.index('target').getAll(feedbackTargetKey(target)), entries =>
        done(entries.sort((first, second) => first.queuedAt - second.queuedAt)));
    });
  }, signal);
}

export async function queueOfflineAssemblyFeedback(accountKey: string, target: AssemblyFeedbackTarget, input: AssemblyFeedbackValue, signal: AbortSignal) {
  const value = input.kind === 'comment' ? { kind: input.kind, text: input.text.trim() } : input;
  if (value.kind === 'comment' && (!value.text || value.text.length > feedbackTextLimit)) throw new Error('Проверьте длину замечания.');
  const operationId = crypto.randomUUID();
  const queued = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) throw invalidOwner();
      read<QueuedAssemblyFeedback[]>(stores.feedback.index('target').getAll(feedbackTargetKey(target)), entries => {
        if (value.kind === 'ready' && entries.some(entry => entry.kind === 'ready' && entry.state !== 'rejected')) { done(false); return; }
        read(stores.feedback.index('state').count('pending'), count => {
          if (count >= feedbackLimit) throw new Error('Достигнут предел действий без сети. Подключитесь, чтобы их передать.');
          const entry: QueuedAssemblyFeedback = { ...target, ...value, operationId, queuedAt: Date.now(), state: 'pending' };
          stores.feedback.add(entry);
          done(true);
        });
      });
    });
  }, signal);
  if (queued) publish();
}

export async function readOfflineFile(record: OfflinePackageRecord, path: string, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const blob = await transaction<Blob>(path === 'scene.json' ? 'readwrite' : 'readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== record.accountKey) throw invalidOwner();
      read<OfflinePackageRecord | undefined>(stores.packages.get([record.accountKey, record.manifest.assignment.id]), active => {
        if (active?.id !== record.id) throw invalidOwner();
        const file = active.manifest.files.find(entry => entry.path === path);
        if (!file) throw new Error('В комплекте нет запрошенного файла.');
        read<Block[]>(stores.blocks.index('file').getAll([active.id, path]), blocks => {
          signal?.throwIfAborted();
          if (blocks.length !== file.chunkSha256.length || blocks.some(({ index, blob }, at) =>
            at !== index || blob.size !== Math.min(offlineChunkBytes, file.bytes - at * offlineChunkBytes))) {
            throw new Error('Локальная копия неполная.');
          }
          if (path === 'scene.json') stores.packages.put({ ...active, lastOpenedAt: Date.now() });
          done(new Blob(blocks.map(block => block.blob), { type: file.mime }));
        });
      });
    });
  }, signal);
  signal?.throwIfAborted();
  return blob;
}

function matches(lease: LeaseRow | undefined, target: OfflineLease): lease is LeaseRow {
  return !!lease && lease.id === target.id && lease.generation === target.generation && lease.accountKey === target.accountKey;
}

export function claimOfflineSync(accountKey: string): Promise<OfflineLease | undefined> {
  return transaction<OfflineLease | undefined>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) { done(undefined); return; }
      read<LeaseRow | undefined>(stores.lease.get(current), previous => {
        if (previous?.generation === owner.generation && previous.expiresAt > Date.now()) { done(undefined); return; }
        if (previous?.staged) removeBlocks(stores, read, previous.staged);
        const lease = { id: token(), accountKey, generation: owner.generation };
        stores.lease.put({ ...lease, expiresAt: Date.now() + ttl }, current);
        done(lease);
      });
    });
  });
}

function withLease<T>(lease: OfflineLease, work: (stores: Stores, read: Read, active: LeaseRow, done: (value: T) => void) => void,
  signal?: AbortSignal) {
  return transaction<T>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== lease.accountKey || owner.generation !== lease.generation) throw invalidOwner();
      read<LeaseRow | undefined>(stores.lease.get(current), active => {
        if (!matches(active, lease)) throw invalidOwner();
        work(stores, read, { ...active, expiresAt: Date.now() + ttl }, done);
      });
    });
  }, signal);
}

export function pendingOfflineAssemblyFeedback(lease: OfflineLease, signal: AbortSignal) {
  return withLease<QueuedAssemblyFeedback[]>(lease, (stores, read, _active, done) => {
    read<QueuedAssemblyFeedback[]>(stores.feedback.index('state').getAll('pending'), done);
  }, signal);
}

export async function settleOfflineAssemblyFeedback(lease: OfflineLease, operationId: string, state: 'sent' | 'rejected', signal: AbortSignal) {
  const changed = await withLease<boolean>(lease, (stores, read, _active, done) => {
    read<QueuedAssemblyFeedback | undefined>(stores.feedback.get(operationId), entry => {
      if (entry?.state !== 'pending') { done(false); return; }
      stores.feedback.put({ ...entry, state });
      read<QueuedAssemblyFeedback[]>(stores.feedback.getAll(), entries => {
        const settled = entries.filter(entry => entry.state !== 'pending').sort((first, second) => second.queuedAt - first.queuedAt);
        for (const old of settled.slice(feedbackLimit)) stores.feedback.delete(old.operationId);
        done(true);
      });
    });
  }, signal);
  if (changed) publish();
}

export async function reconcileOfflinePackages(lease: OfflineLease, present: ReadonlySet<string>, signal: AbortSignal) {
  const changed = await withLease<boolean>(lease, (stores, read, active, done) => {
    let removed = false;
    const request = stores.packages.index('account').openCursor(lease.accountKey);
    read(request, cursor => {
      signal.throwIfAborted();
      if (!cursor) {
        stores.lease.put(active, current);
        done(removed);
        return;
      }
      const record = cursor.value as OfflinePackageRecord;
      if (!present.has(record.manifest.assignment.id)) {
        cursor.delete();
        removeBlocks(stores, read, record.id);
        removed = true;
      }
      cursor.continue();
    });
  }, signal);
  if (changed) publish();
}

export async function clearDeniedOfflineOwner(lease: OfflineLease, signal: AbortSignal) {
  const changed = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== lease.accountKey || owner.generation !== lease.generation) { done(false); return; }
      read<LeaseRow | undefined>(stores.lease.get(current), active => {
        if (!matches(active, lease)) { done(false); return; }
        signal.throwIfAborted();
        forgetOwner(stores);
        done(true);
      });
    });
  }, signal);
  if (changed) publish();
  return changed;
}

export function renewOfflineSync(lease: OfflineLease) {
  return withLease<void>(lease, (stores, _read, active, done) => { stores.lease.put(active, current); done(undefined); });
}

export function startOfflinePackage(lease: OfflineLease) {
  return withLease<string>(lease, (stores, read, active, done) => {
    if (active.staged) removeBlocks(stores, read, active.staged);
    const staged = token();
    stores.lease.put({ ...active, staged }, current);
    done(staged);
  });
}

export function writeOfflineBlock(lease: OfflineLease, packageId: string, path: string, index: number, blob: Blob) {
  return withLease<void>(lease, (stores, _read, active, done) => {
    if (active.staged !== packageId) throw invalidOwner();
    stores.blocks.add({ packageId, path, index, blob });
    stores.lease.put(active, current);
    done(undefined);
  });
}

export async function promoteOfflinePackage(lease: OfflineLease, id: string, manifest: OfflineManifest, signal: AbortSignal) {
  await withLease<void>(lease, (stores, read, active, done) => {
    signal.throwIfAborted();
    if (active.staged !== id) throw invalidOwner();
    read<OfflinePackageRecord | undefined>(stores.packages.get([lease.accountKey, manifest.assignment.id]), previous => {
      signal.throwIfAborted();
      const record: OfflinePackageRecord = { id, accountKey: lease.accountKey, manifest, downloadedAt: Date.now() };
      if (previous?.lastOpenedAt !== undefined) record.lastOpenedAt = previous.lastOpenedAt;
      stores.packages.put(record);
      if (previous && previous.id !== id) removeBlocks(stores, read, previous.id);
      stores.lease.put({ ...active, staged: undefined }, current);
      done(undefined);
    });
  }, signal);
  publish();
}

export function discardOfflinePackage(lease: OfflineLease, id: string) {
  return transaction<void>('readwrite', (stores, read, done) => {
    read<LeaseRow | undefined>(stores.lease.get(current), active => {
      if (matches(active, lease) && active.staged === id) {
        removeBlocks(stores, read, id);
        stores.lease.put({ ...active, staged: undefined }, current);
      }
      done(undefined);
    });
  });
}

export function releaseOfflineSync(lease: OfflineLease) {
  return transaction<void>('readwrite', (stores, read, done) => {
    read<LeaseRow | undefined>(stores.lease.get(current), active => {
      if (matches(active, lease)) {
        if (active.staged) removeBlocks(stores, read, active.staged);
        stores.lease.delete(current);
      }
      done(undefined);
    });
  });
}
