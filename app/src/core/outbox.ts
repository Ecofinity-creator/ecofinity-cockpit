import { api, ApiError } from './api';

/**
 * Uitgaande formulieren (bv. werfrisicoanalyse) bewaren op het toestel tot ze verstuurd zijn.
 * Zelfde aanpak als de fotowachtrij: geen bereik op de werf = niets kwijt.
 */
export interface OutboxItem { id: string; path: string; body: unknown; label: string; createdAt: number; tries: number; error?: string; sentId?: number }
const DB = 'ecofinity-outbox'; const STORE = 'outbox';
function db(): Promise<IDBDatabase> {
  return new Promise((ok, ko) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'id' }); };
    req.onsuccess = () => ok(req.result); req.onerror = () => ko(req.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await db();
  return new Promise((ok, ko) => {
    const t = d.transaction(STORE, mode); const s = t.objectStore(STORE);
    const r = fn(s); let out: T | undefined;
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => ok(out); t.onerror = () => ko(t.error);
  });
}
export async function outboxItems(): Promise<OutboxItem[]> {
  return ((await tx<OutboxItem[]>('readonly', (s) => s.getAll())) || []).sort((a, b) => a.createdAt - b.createdAt);
}
type Listener = (items: OutboxItem[]) => void;
const listeners = new Set<Listener>();
async function notify() { const items = await outboxItems(); listeners.forEach((fn) => fn(items)); }
export function subscribeOutbox(fn: Listener): () => void { listeners.add(fn); void notify(); return () => listeners.delete(fn); }

/** Toevoegen en meteen proberen te versturen. Geeft het server-antwoord als dat lukte, anders null (blijft wachten). */
export async function sendOrQueue<T extends { id: number }>(id: string, path: string, body: unknown, label: string): Promise<T | null> {
  await tx('readwrite', (s) => s.put({ id, path, body, label, createdAt: Date.now(), tries: 0 } as OutboxItem));
  await notify();
  return trySend<T>(id);
}
async function trySend<T>(id: string): Promise<T | null> {
  const item = (await outboxItems()).find((x) => x.id === id);
  if (!item) return null;
  try {
    const r = await api<T>(item.path, { body: item.body });
    await tx('readwrite', (s) => s.delete(id));
    await notify();
    return r;
  } catch (e) {
    const err = e as ApiError;
    const temporary = err.status === 0 || err.status >= 500 || err.status === 401;
    await tx('readwrite', (s) => s.put({ ...item, tries: item.tries + 1, error: temporary ? undefined : err.message }));
    await notify();
    if (!temporary) throw err;
    return null;
  }
}
let busy = false;
export async function processOutbox(): Promise<void> {
  if (busy || !navigator.onLine) return;
  busy = true;
  try { for (const it of await outboxItems()) { if (!it.error) await trySend(it.id).catch(() => {}); } } finally { busy = false; }
}
export async function removeOutbox(id: string): Promise<void> { await tx('readwrite', (s) => s.delete(id)); await notify(); }
export function startOutboxWorker(): void {
  window.addEventListener('online', () => void processOutbox());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void processOutbox(); });
  setInterval(() => void processOutbox(), 60_000);
  void processOutbox();
}
