import { api } from '../../core/api';

export interface DocItem { id: string; name: string; isFolder: boolean; childCount: number | null; size: number; mimeType: string | null; modifiedAt: string | null; path?: string }
export interface Listing { folder: DocItem; path: string[]; items: DocItem[]; crumbs?: { id: string; name: string }[] }

export const rootListing = () => api<Listing>('/api/manuals/root');
export const folderListing = (id: string) => api<Listing>(`/api/manuals/items/${encodeURIComponent(id)}`);
export const searchManuals = (q: string) => api<{ items: DocItem[] }>(`/api/manuals/search?q=${encodeURIComponent(q)}`);
export const downloadUrl = (id: string) => api<{ url: string; name: string }>(`/api/manuals/items/${encodeURIComponent(id)}/download`);
export const manualPath = (id: string) => `/handleiding/${encodeURIComponent(id)}`;

/** ID uit een gescande QR-code van een toestel (cockpit-link …#handleiding=<id> of app-link …#/handleiding/<id>). */
export function manualIdFromScan(text: string): string | null {
  const m = /[#&?]handleiding=([A-Za-z0-9!_-]{5,100})/.exec(text) || /#\/handleiding\/([A-Za-z0-9!_%-]{5,140})/.exec(text);
  return m ? decodeURIComponent(m[1]) : null;
}

export interface DocRef { id: string; name: string }
export interface Machine { id: number; brand: string | null; name: string; model: string | null; serial: string | null; note: string | null; locationId: number | null; location: string | null; locationNote: string | null; accessory: boolean; docs: DocRef[]; safety: DocRef[] }
export interface MachineList { items: Machine[]; locations: { id: number; name: string; note: string | null }[] }
export interface MachineFor { inMachines: boolean; item: { id: string; name: string; isFolder: boolean; path: string } | null; units: Machine[]; docs: DocRef[]; safety: DocRef[] }
export const machineList = () => api<MachineList>('/api/machines');
export const machineInfo = (id: string) => api<{ machine: Machine; same: Machine[] }>(`/api/machines/${encodeURIComponent(id)}`);
export const machineFor = (itemId: string) => api<MachineFor>(`/api/machines/for/${encodeURIComponent(itemId)}`);
/** Nummer uit de sticker van één toestel (…#machine=<id> of …#/machine/<id>). */
export const machineIdFromScan = (text: string): string | null => { const m = /[#&?]machine=(\d{1,9})\b/.exec(text) || /#\/machine\/(\d{1,9})\b/.exec(text); return m ? m[1] : null; };

/** Bestand openen: venster meteen openen (anders blokkeert de gsm het), daarna het adres invullen. */
export async function openFile(id: string): Promise<void> {
  const w = window.open('', '_blank');
  try {
    const { url } = await downloadUrl(id);
    if (w) w.location.href = url; else location.href = url;
  } catch (e) { if (w) w.close(); throw e; }
}
