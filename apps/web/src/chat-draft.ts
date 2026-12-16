import type { ChatSubmission } from './types';
import { clearQuestionDrafts } from './question-draft';

const storageKey = 'pero-chat-recovery-v1';
const table = 'submissions';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const draftLifetime = 24 * 60 * 60 * 1000;

type Sealed = { iv: ArrayBuffer; bytes: Blob };
type Record = { id: string; tabId: string; requestKey: string; expiresAt: number; manifest: Sealed; files: Sealed[] };
type Manifest = Omit<ChatSubmission, 'files'> & { files: { name: string; type: string; lastModified: number }[] };
type Tab = { id: string; value: string; key: CryptoKey };

async function tab(create: boolean): Promise<Tab | undefined> {
  if (!crypto.subtle) return;
  let value = sessionStorage.getItem(storageKey);
  if (!value && create) {
    const hex = (length: number) => Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => byte.toString(16).padStart(2, '0')).join('');
    value = `${hex(16)}.${hex(32)}`;
    sessionStorage.setItem(storageKey, value);
  }
  if (!value || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(value)) return;
  const [id, secret] = value.split('.');
  const bytes = Uint8Array.from(secret.match(/../g) ?? [], byte => parseInt(byte, 16));
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { id, value, key };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('pero-chat-recovery', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(table, { keyPath: 'id' });
      store.createIndex('expiresAt', 'expiresAt');
      store.createIndex('tabId', 'tabId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => T): Promise<T> {
  const db = await openDb();
  try {
    const transaction = db.transaction(table, mode);
    const complete = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
    let result: T;
    try { result = operation(transaction.objectStore(table)); }
    catch (error) {
      transaction.abort();
      await complete.catch(() => undefined);
      throw error;
    }
    await complete;
    return result;
  } finally {
    db.close();
  }
}

function removeRecords(store: IDBObjectStore, index: string, range: IDBKeyRange) {
  const request = store.index(index).openKeyCursor(range);
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    store.delete(cursor.primaryKey);
    cursor.continue();
  };
}

async function seal(key: CryptoKey, id: string, index: number, bytes: ArrayBuffer): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12)).buffer;
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`${id}:${index}`) }, key, bytes);
  return { iv, bytes: new Blob([encrypted]) };
}

async function unseal(key: CryptoKey, id: string, index: number, entry: Sealed) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: entry.iv, additionalData: encoder.encode(`${id}:${index}`) }, key, await entry.bytes.arrayBuffer());
}

export async function saveChatDraft(projectId: string, submission: ChatSubmission): Promise<boolean> {
  try {
    const current = await tab(true);
    if (!current) return false;
    const id = `${current.id}:${projectId}`;
    const manifest: Manifest = { ...submission, files: submission.files.map(({ name, type, lastModified }) => ({ name, type, lastModified })) };
    const files: Sealed[] = [];
    for (const [index, file] of submission.files.entries()) files.push(await seal(current.key, id, index, await file.arrayBuffer()));
    const payload = await seal(current.key, id, -1, encoder.encode(JSON.stringify(manifest)).buffer);
    const stored: Record = { id, tabId: current.id, requestKey: submission.key, expiresAt: Date.now() + draftLifetime, manifest: payload, files };
    return await withStore('readwrite', store => {
      if (sessionStorage.getItem(storageKey) !== current.value) return false;
      removeRecords(store, 'expiresAt', IDBKeyRange.upperBound(Date.now()));
      store.put(stored);
      return true;
    });
  } catch { return false; }
}

export async function loadChatDraft(projectId: string): Promise<ChatSubmission | undefined> {
  try {
    const current = await tab(false);
    if (!current) return;
    const id = `${current.id}:${projectId}`;
    const request = await withStore('readwrite', store => {
      removeRecords(store, 'expiresAt', IDBKeyRange.upperBound(Date.now()));
      return store.get(id);
    });
    const stored = request.result as Record | undefined;
    if (!stored || stored.expiresAt <= Date.now()) return;
    const manifest = JSON.parse(decoder.decode(await unseal(current.key, id, -1, stored.manifest))) as Manifest;
    if (manifest.key !== stored.requestKey || stored.files.length !== manifest.files.length) return;
    const files: File[] = [];
    for (const [index, entry] of stored.files.entries()) {
      const meta = manifest.files[index];
      files.push(new File([await unseal(current.key, id, index, entry)], meta.name, meta));
    }
    if (sessionStorage.getItem(storageKey) === current.value) return { ...manifest, files };
  } catch { /* Unavailable or expired storage leaves the server copy authoritative. */ }
}

export async function removeChatDraft(projectId: string, requestKey: string): Promise<void> {
  try {
    const current = await tab(false);
    if (!current) return;
    const id = `${current.id}:${projectId}`;
    await withStore('readwrite', store => {
      const request = store.get(id);
      request.onsuccess = () => {
        if ((request.result as Record | undefined)?.requestKey === requestKey) store.delete(id);
      };
    });
  } catch { /* A deleted browser store needs no cleanup. */ }
}

export async function clearTabChatDrafts(): Promise<void> {
  clearQuestionDrafts();
  try {
    const tabId = sessionStorage.getItem(storageKey)?.split('.')[0];
    sessionStorage.removeItem(storageKey);
    if (tabId) await withStore('readwrite', store => removeRecords(store, 'tabId', IDBKeyRange.only(tabId)));
  } catch { /* Forget the key even if the browser cannot remove ciphertext. */ }
}
