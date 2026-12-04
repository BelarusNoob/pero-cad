import { offlineChunkBytes, type OfflineAssignment, type OfflineIdentity, type OfflineManifest, type OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract';
import { feedbackTextLimit } from '../../../packages/web-model/src/assembly-feedback-contract';
import type { AssemblyFeedbackTarget, AssemblyFeedbackValue, QueuedAssemblyFeedback } from './assembly-feedback-sync';
import { offlinePackageExpired } from './offline-assembly-retention';

const database = 'pero-offline-assembly-v1';
const current = 'current';
const ttl = 180_000;
const tables = ['identity', 'lease', 'packages', 'blocks', 'feedback', 'suppression'] as const;
const keyPattern = /^[a-f0-9]{64}$/u;
const feedbackLimit = 200;
const invalidOwner = () => new DOMException('Сеанс локального комплекта завершён.', 'AbortError');

type Owner = { generation: string; identity: OfflineIdentity };
type OfflineLease = { id: string; accountKey: string; generation: string };
type PackageTarget = { assignmentId: string; revisionId: string };
type LeaseRow = OfflineLease & { expiresAt: number; browserLock?: true; staged?: string; stagedTarget?: PackageTarget; interrupted?: boolean };
export type OfflinePackageSuppression = PackageTarget & { reason: 'manual' | 'expired' };
type SuppressionRow = OfflinePackageSuppression & { accountKey: string };
type Block = { packageId: string; path: string; index: number } &
  ({ bytes: ArrayBuffer; blob?: never } | { bytes?: never; blob: Blob });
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
    const request = indexedDB.open(database, 3);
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
      if (event.oldVersion < 2) {
        const feedback = db.createObjectStore('feedback', { keyPath: 'operationId' });
        feedback.createIndex('target', ['assignmentId', 'revisionId']);
        feedback.createIndex('state', 'state');
      }
      if (event.oldVersion < 3) {
        const suppression = db.createObjectStore('suppression', { keyPath: ['accountKey', 'assignmentId'] });
        suppression.createIndex('account', 'accountKey');
        // Загрузка из предыдущей версии вкладки больше не сможет записать блоки в эту схему.
        if (event.oldVersion > 0) {
          const transaction = request.transaction!;
          const lease = transaction.objectStore('lease');
          const read: Read = (request, apply) => { request.onsuccess = () => apply(request.result); };
          read<LeaseRow | undefined>(lease.get(current), row => {
            if (row?.staged) removeBlocks(transaction.objectStore('blocks'), read, row.staged);
            lease.delete(current);
          });
        }
      }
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
      let abortRequested = false;
      const cancel = () => fail(signal?.reason ?? invalidOwner());
      const clean = () => signal?.removeEventListener('abort', cancel);
      tx.oncomplete = () => { clean(); resolve(output); };
      tx.onabort = () => { clean(); reject(failure ?? tx.error ?? invalidOwner()); };
      signal?.addEventListener('abort', cancel, { once: true });
      function fail(error: unknown) {
        if (abortRequested) return;
        try {
          tx.abort();
          abortRequested = true;
          failure = error;
        } catch (abortError) {
          // IndexedDB могла уже завершить операцию до вызова наших обработчиков события.
          if (abortError instanceof DOMException && abortError.name === 'InvalidStateError') return;
          clean();
          reject(abortError);
        }
      }
      const read: Read = (request, apply) => {
        request.onsuccess = () => { try { apply(request.result); } catch (error) { fail(error); } };
      };
      try { work(stores, read, value => { output = value; }); } catch (error) { fail(error); }
    });
  } finally { db.close(); }
}

const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');

function removeBlocks(blocks: IDBObjectStore, read: Read, packageId: string, done?: () => void) {
  read(blocks.index('packageId').openKeyCursor(packageId), cursor => {
    if (!cursor) { done?.(); return; }
    blocks.delete(cursor.primaryKey);
    cursor.continue();
  });
}

function forgetOwner(stores: Stores) {
  stores.packages.clear();
  stores.blocks.clear();
  stores.lease.clear();
  stores.feedback.clear();
  stores.suppression.clear();
  stores.identity.clear();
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

type OfflineLabelOwner = Pick<OfflineLease, 'accountKey' | 'generation'>;
const labelDenialKey = ({ generation }: OfflineLabelOwner, labelKey: string) => ['denied-label', generation, labelKey];
const labelOwnerMatches = (owner: Owner | undefined, expected: OfflineLabelOwner) =>
  owner?.identity.key === expected.accountKey && owner.generation === expected.generation;

export async function readOfflineLabelOwner(accountKey: string, signal: AbortSignal): Promise<OfflineLabelOwner | null | undefined> {
  if (typeof indexedDB === 'undefined') return;
  return transaction<OfflineLabelOwner | null | undefined>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (!owner) { done(undefined); return; }
      done(owner.identity.key === accountKey ? { accountKey, generation: owner.generation } : null);
    });
  }, signal);
}

export async function hasOfflineLabelDenial(expected: OfflineLabelOwner, labelKey: string, signal: AbortSignal): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return true;
  return transaction<boolean>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (!labelOwnerMatches(owner, expected)) { done(true); return; }
      read(stores.identity.get(labelDenialKey(expected, labelKey)), value => done(value === true));
    });
  }, signal);
}

export async function recordOfflineLabelDecision(expected: OfflineLabelOwner, labelKey: string,
  decision: 'allow' | 'deny' | 'expire', signal: AbortSignal): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  const applied = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (!labelOwnerMatches(owner, expected)) { done(false); return; }
      if (decision === 'expire') forgetOwner(stores);
      else {
        const key = labelDenialKey(expected, labelKey);
        if (decision === 'deny') stores.identity.put(true, key);
        else stores.identity.delete(key);
      }
      done(true);
    });
  }, signal);
  if (applied && decision === 'expire') publish();
  return applied;
}

function packageTarget(assignment: OfflineAssignment): PackageTarget {
  return { assignmentId: assignment.id, revisionId: assignment.revision.id };
}

function sameTarget(left: PackageTarget | undefined, right: PackageTarget) {
  return left?.assignmentId === right.assignmentId && left.revisionId === right.revisionId;
}

function suppressPackage(stores: Stores, read: Read, record: OfflinePackageRecord, reason: OfflinePackageSuppression['reason'], done: () => void) {
  const target = packageTarget(record.manifest.assignment);
  stores.packages.delete([record.accountKey, target.assignmentId]);
  const finish = () => {
    stores.suppression.put({ accountKey: record.accountKey, ...target, reason });
    done();
  };
  read<LeaseRow | undefined>(stores.lease.get(current), lease => {
    if (lease?.accountKey === record.accountKey && lease.staged && sameTarget(lease.stagedTarget, target)) {
      removeBlocks(stores.blocks, read, lease.staged, () => {
        stores.lease.put({ ...lease, staged: undefined, stagedTarget: undefined, interrupted: true }, current);
        removeBlocks(stores.blocks, read, record.id, finish);
      });
    } else removeBlocks(stores.blocks, read, record.id, finish);
  });
}

type OfflineCache = { packages: OfflinePackageRecord[]; suppressed: OfflinePackageSuppression[] };

export async function readOfflineCache(accountKey: string): Promise<OfflineCache> {
  const empty = { packages: [], suppressed: [] };
  if (typeof indexedDB === 'undefined' || !keyPattern.test(accountKey)) return empty;
  const result = await transaction<OfflineCache & { changed?: boolean }>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) { done(empty); return; }
      read<OfflinePackageRecord[]>(stores.packages.index('account').getAll(accountKey), records => {
        const now = Date.now();
        const packages: OfflinePackageRecord[] = [];
        const expired: OfflinePackageRecord[] = [];
        for (const record of records) (offlinePackageExpired(record, now) ? expired : packages).push(record);
        const finish = () => read<SuppressionRow[]>(stores.suppression.index('account').getAll(accountKey), rows => {
          const suppressed = rows.map(({ assignmentId, revisionId, reason }) => ({ assignmentId, revisionId, reason }));
          done({ packages, suppressed, changed: expired.length > 0 });
        });
        let remaining = expired.length;
        if (!remaining) finish();
        else for (const record of expired) suppressPackage(stores, read, record, 'expired', () => { if (--remaining === 0) finish(); });
      });
    });
  });
  if (result.changed) publish();
  return { packages: result.packages, suppressed: result.suppressed };
}

export async function listOfflinePackages(accountKey: string): Promise<OfflinePackageRecord[]> {
  return (await readOfflineCache(accountKey)).packages;
}

export async function removeOfflinePackage(record: OfflinePackageRecord): Promise<boolean> {
  const target = packageTarget(record.manifest.assignment);
  const removed = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== record.accountKey) throw invalidOwner();
      read<OfflinePackageRecord | undefined>(stores.packages.get([record.accountKey, target.assignmentId]), active => {
        if (!active || active.manifest.assignment.revision.id !== target.revisionId) { done(false); return; }
        suppressPackage(stores, read, active, 'manual', () => done(true));
      });
    });
  });
  if (removed) publish();
  return removed;
}

export async function requestOfflinePackage(accountKey: string, assignmentId: string, revisionId: string): Promise<void> {
  await transaction<void>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) throw invalidOwner();
      const key = [accountKey, assignmentId];
      read<SuppressionRow | undefined>(stores.suppression.get(key), row => {
        if (row?.revisionId === revisionId) stores.suppression.delete(key);
        done(undefined);
      });
    });
  });
  publish();
}

export async function touchOfflinePackage(record: OfflinePackageRecord, signal?: AbortSignal): Promise<void> {
  const opened = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== record.accountKey) throw invalidOwner();
      read<OfflinePackageRecord | undefined>(stores.packages.get([record.accountKey, record.manifest.assignment.id]), active => {
        if (active?.id !== record.id) throw invalidOwner();
        const now = Date.now();
        if (offlinePackageExpired(active, now)) { suppressPackage(stores, read, active, 'expired', () => done(false)); return; }
        stores.packages.put({ ...active, lastOpenedAt: now });
        done(true);
      });
    });
  }, signal);
  if (!opened) { publish(); throw new Error('Срок хранения офлайн-комплекта истёк.'); }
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
  const blob = await transaction<Blob>('readonly', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== record.accountKey) throw invalidOwner();
      read<OfflinePackageRecord | undefined>(stores.packages.get([record.accountKey, record.manifest.assignment.id]), active => {
        if (active?.id !== record.id) throw invalidOwner();
        if (offlinePackageExpired(active)) throw new Error('Срок хранения офлайн-комплекта истёк.');
        const file = active.manifest.files.find(entry => entry.path === path);
        if (!file) throw new Error('В комплекте нет запрошенного файла.');
        read<Block[]>(stores.blocks.index('file').getAll([active.id, path]), blocks => {
          signal?.throwIfAborted();
          const parts = blocks.map(block => block.bytes ?? block.blob);
          if (blocks.length !== file.chunkSha256.length || parts.some((part, at) => {
            const size = part instanceof ArrayBuffer ? part.byteLength : part instanceof Blob ? part.size : -1;
            return blocks[at].index !== at || size !== Math.min(offlineChunkBytes, file.bytes - at * offlineChunkBytes);
          })) {
            throw new Error('Локальная копия неполная.');
          }
          done(new Blob(parts, { type: file.mime }));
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

export function claimOfflineSync(accountKey: string, browserLock = false, signal?: AbortSignal): Promise<OfflineLease | undefined> {
  return transaction<OfflineLease | undefined>('readwrite', (stores, read, done) => {
    read<Owner | undefined>(stores.identity.get(current), owner => {
      if (owner?.identity.key !== accountKey) { done(undefined); return; }
      read<LeaseRow | undefined>(stores.lease.get(current), previous => {
        // Полученная блокировка браузера подтверждает, что предыдущая вкладка уже потеряла свою блокировку.
        const displaced = browserLock && previous?.browserLock === true;
        if (previous?.generation === owner.generation && previous.expiresAt > Date.now() && !displaced) { done(undefined); return; }
        if (previous?.staged) removeBlocks(stores.blocks, read, previous.staged);
        const lease = { id: token(), accountKey, generation: owner.generation };
        const row: LeaseRow = { ...lease, expiresAt: Date.now() + ttl, ...(browserLock && { browserLock: true }) };
        stores.lease.put(row, current);
        done(lease);
      });
    });
  }, signal);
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

export async function reconcileOfflinePackages(lease: OfflineLease, present: ReadonlyMap<string, string>, signal: AbortSignal) {
  const changed = await withLease<boolean>(lease, (stores, read, active, done) => {
    let removed = false;
    read(stores.packages.index('account').openCursor(lease.accountKey), cursor => {
      signal.throwIfAborted();
      if (!cursor) {
        discardOldSuppression();
        return;
      }
      const record = cursor.value as OfflinePackageRecord;
      if (!present.has(record.manifest.assignment.id)) {
        cursor.delete();
        removeBlocks(stores.blocks, read, record.id);
        removed = true;
      }
      cursor.continue();
    });

    function discardOldSuppression() {
      read(stores.suppression.index('account').openCursor(lease.accountKey), cursor => {
        signal.throwIfAborted();
        if (!cursor) {
          stores.lease.put(active, current);
          done(removed);
          return;
        }
        const row = cursor.value as SuppressionRow;
        if (present.get(row.assignmentId) !== row.revisionId) { cursor.delete(); removed = true; }
        cursor.continue();
      });
    }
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
  return withLease<void>(lease, (stores, _read, active, done) => {
    if (active.interrupted) throw invalidOwner();
    stores.lease.put(active, current);
    done(undefined);
  });
}

export function startOfflinePackage(lease: OfflineLease, assignment: OfflineAssignment, signal?: AbortSignal) {
  const stagedTarget = packageTarget(assignment);
  return withLease<string | undefined>(lease, (stores, read, active, done) => {
    if (active.interrupted) throw invalidOwner();
    read<SuppressionRow | undefined>(stores.suppression.get([lease.accountKey, stagedTarget.assignmentId]), row => {
      if (sameTarget(row, stagedTarget)) { done(undefined); return; }
      if (active.staged) removeBlocks(stores.blocks, read, active.staged);
      const staged = token();
      stores.lease.put({ ...active, staged, stagedTarget }, current);
      done(staged);
    });
  }, signal);
}

export async function writeOfflineBlock(lease: OfflineLease, packageId: string, path: string, index: number, blob: Blob) {
  // WebKit для Windows может отклонить Blob в IndexedDB. Сохраняем ограниченный блок как массив байтов.
  const bytes = await blob.arrayBuffer();
  return withLease<void>(lease, (stores, _read, active, done) => {
    if (active.staged !== packageId) throw invalidOwner();
    stores.blocks.add({ packageId, path, index, bytes });
    stores.lease.put(active, current);
    done(undefined);
  });
}

export async function promoteOfflinePackage(lease: OfflineLease, id: string, manifest: OfflineManifest, signal: AbortSignal) {
  const target = packageTarget(manifest.assignment);
  const key = [lease.accountKey, target.assignmentId];
  await withLease<void>(lease, (stores, read, active, done) => {
    signal.throwIfAborted();
    if (active.staged !== id || !sameTarget(active.stagedTarget, target)) throw invalidOwner();
    read<SuppressionRow | undefined>(stores.suppression.get(key), row => {
      if (sameTarget(row, target)) throw invalidOwner();
      read<OfflinePackageRecord | undefined>(stores.packages.get(key), previous => {
        signal.throwIfAborted();
        const record: OfflinePackageRecord = { id, accountKey: lease.accountKey, manifest, downloadedAt: Date.now() };
        stores.packages.put(record);
        if (previous && previous.id !== id) removeBlocks(stores.blocks, read, previous.id);
        if (row) stores.suppression.delete(key);
        stores.lease.put({ ...active, staged: undefined, stagedTarget: undefined }, current);
        done(undefined);
      });
    });
  }, signal);
  publish();
}

export function discardOfflinePackage(lease: OfflineLease, id: string) {
  return transaction<void>('readwrite', (stores, read, done) => {
    read<LeaseRow | undefined>(stores.lease.get(current), active => {
      if (matches(active, lease) && active.staged === id) {
        removeBlocks(stores.blocks, read, id);
        stores.lease.put({ ...active, staged: undefined, stagedTarget: undefined }, current);
      }
      done(undefined);
    });
  });
}

export async function releaseOfflineSync(lease: OfflineLease) {
  const interrupted = await transaction<boolean>('readwrite', (stores, read, done) => {
    read<LeaseRow | undefined>(stores.lease.get(current), active => {
      if (!matches(active, lease)) { done(false); return; }
      if (active.staged) removeBlocks(stores.blocks, read, active.staged);
      stores.lease.delete(current);
      done(active.interrupted === true);
    });
  });
  if (interrupted) publish();
}
