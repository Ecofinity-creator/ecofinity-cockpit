import { api, ApiError } from './api';

/**
 * Foto's: verkleinen op het toestel, dan in een wachtrij (IndexedDB) die uploadt zodra er
 * verbinding is. Zo gaat er geen foto verloren bij slecht bereik in de bestelwagen.
 */
export type PhotoKind = 'herstelling' | 'uitlening' | 'bestelling' | 'risico' | 'punt' | 'interventie' | 'werkbon' | 'retour' | 'bezoek' | 'afspraak';
export interface QueuedPhoto { id: string; kind: PhotoKind; entityId: number; label: string; caption: string | null; blob: Blob; createdAt: number; tries: number; error?: string }
export interface Photo { id: number; name: string; size: number; caption: string | null; created_by: string | null; created_at: string }

const MAX_SIDE = 1600;
const QUALITY = 0.8;

/** Foto verkleinen naar max. 1600 px (JPEG). Draaiing volgens EXIF gebeurt door de browser. */
export async function resizePhoto(file: Blob): Promise<Blob> {
  let bmp: ImageBitmap | HTMLImageElement;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    bmp = await new Promise<HTMLImageElement>((ok, ko) => { const img = new Image(); img.onload = () => ok(img); img.onerror = () => ko(new Error('Geen geldige foto.')); img.src = URL.createObjectURL(file); });
  }
  const w0 = bmp.width; const h0 = bmp.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(w0, h0));
  const w = Math.round(w0 * scale); const h = Math.round(h0 * scale);
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Foto verwerken mislukt.');
  ctx.drawImage(bmp, 0, 0, w, h);
  if ('close' in bmp) bmp.close();
  return new Promise((ok, ko) => canvas.toBlob((b) => (b ? ok(b) : ko(new Error('Foto verwerken mislukt.'))), 'image/jpeg', QUALITY));
}

// ---------- IndexedDB ----------
const DB = 'ecofinity-app'; const STORE = 'photoQueue';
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
export async function queued(): Promise<QueuedPhoto[]> {
  return ((await tx<QueuedPhoto[]>('readonly', (s) => s.getAll())) || []).sort((a, b) => a.createdAt - b.createdAt);
}

// ---------- wachtrij ----------
type Listener = (items: QueuedPhoto[], busy: boolean) => void;
const listeners = new Set<Listener>();
let busy = false;
async function notify() { const items = await queued(); listeners.forEach((fn) => fn(items, busy)); }
export function subscribeQueue(fn: Listener): () => void { listeners.add(fn); void notify(); return () => listeners.delete(fn); }

export async function enqueuePhoto(kind: PhotoKind, entityId: number, label: string, blob: Blob, caption: string | null = null): Promise<void> {
  const item: QueuedPhoto = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, kind, entityId, label, caption, blob, createdAt: Date.now(), tries: 0 };
  await tx('readwrite', (s) => s.put(item));
  await notify();
  void processQueue();
}
export async function removeQueued(id: string): Promise<void> { await tx('readwrite', (s) => s.delete(id)); await notify(); }

/** Alles in de wachtrij proberen te uploaden. Netwerkfout -> blijft staan; echte fout -> foutmelding bij de foto. */
export async function processQueue(): Promise<void> {
  if (busy || !navigator.onLine) return;
  busy = true; await notify();
  try {
    for (const item of await queued()) {
      if (item.error) continue; // wacht op de gebruiker (opnieuw proberen of verwijderen)
      try {
        const q = item.caption ? `?caption=${encodeURIComponent(item.caption)}` : '';
        await api(`/api/fotos/${item.kind}/${item.entityId}${q}`, { raw: item.blob, contentType: 'image/jpeg' });
        await tx('readwrite', (s) => s.delete(item.id));
        uploadedListeners.forEach((fn) => fn(item.kind, item.entityId));
      } catch (e) {
        const err = e as ApiError;
        if (err.status === 0 || err.status >= 500 || err.status === 401) { await tx('readwrite', (s) => s.put({ ...item, tries: item.tries + 1 })); break; }
        await tx('readwrite', (s) => s.put({ ...item, tries: item.tries + 1, error: err.message }));
      }
      await notify();
    }
  } finally { busy = false; await notify(); }
}
export async function retryQueued(id: string): Promise<void> {
  const item = (await queued()).find((x) => x.id === id);
  if (item) { await tx('readwrite', (s) => s.put({ ...item, error: undefined })); void processQueue(); }
}

const uploadedListeners = new Set<(kind: PhotoKind, id: number) => void>();
/** Melding als een foto van dit item geüpload is (lijst vernieuwen). */
export function onPhotoUploaded(fn: (kind: PhotoKind, id: number) => void): () => void { uploadedListeners.add(fn); return () => uploadedListeners.delete(fn); }

export function startQueueWorker(): void {
  window.addEventListener('online', () => void processQueue());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void processQueue(); });
  setInterval(() => void processQueue(), 60_000);
  void processQueue();
}

export const listPhotos = (kind: PhotoKind, id: number) => api<Photo[]>(`/api/fotos/${kind}/${id}`);
export const deletePhoto = (photoId: number) => api(`/api/fotos/foto/${photoId}/delete`, { method: 'POST' });
