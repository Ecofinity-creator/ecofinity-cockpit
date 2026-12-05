import { api } from '../../core/api';

export type ReorderStatus = 'te_bestellen' | 'besteld' | 'ontvangen' | 'geannuleerd';
export interface ReorderRequest {
  id: number; material_item_id: number | null; description: string; quantity: string | null; note: string | null; status: ReorderStatus;
  order_ref: string | null; requested_by: string | null; requested_at: string; ordered_by: string | null; ordered_at: string | null;
  received_by: string | null; received_at: string | null; material_name: string | null; material_group: string | null; material_url: string | null;
  supplier_name: string | null; supplier_kind: string | null; supplier_webshop: string | null; supplier_source: string | null; photo_count: number;
  duplicate?: boolean;
}
export interface MaterialItem { id: number; grp: string; name: string; supplier_id: number | null; wholesaler_id: number | null }
export interface Supplier { id: number; name: string; kind: string }

export const STATUS_LABEL: Record<ReorderStatus, string> = { te_bestellen: 'Te bestellen', besteld: 'Besteld', ontvangen: 'Ontvangen', geannuleerd: 'Geannuleerd' };
export const STATUS_TONE: Record<ReorderStatus, 'orange' | 'blue' | 'green' | 'grey'> = { te_bestellen: 'orange', besteld: 'blue', ontvangen: 'green', geannuleerd: 'grey' };

export const listRequests = (all = false, q = '') => api<ReorderRequest[]>(`/api/bestel/requests?${new URLSearchParams({ ...(all ? { status: 'all' } : {}), ...(q ? { q } : {}) })}`);
export const getRequest = (id: number) => api<ReorderRequest>(`/api/bestel/requests/${id}`);
export const createRequest = (b: { materialItemId?: number | null; description?: string; quantity?: string | null; note?: string | null }) => api<ReorderRequest>('/api/bestel/requests', { body: b });
export const updateRequest = (id: number, b: Record<string, unknown>) => api<ReorderRequest>(`/api/bestel/requests/${id}`, { body: b });
export const loadMaterials = () => api<{ items: MaterialItem[]; suppliers: Supplier[] }>('/api/materials');
export const counts = () => api<{ te_bestellen: number; zonder_leverancier: number; besteld: number }>('/api/bestel/counts');

/** Zoeken zonder accenten/hoofdletters, op alle woorden ("kabel 200" vindt "Kabelbinders 200 mm"). */
export const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function matches(item: MaterialItem, q: string): boolean {
  const hay = norm(`${item.name} ${item.grp}`);
  return norm(q).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}
