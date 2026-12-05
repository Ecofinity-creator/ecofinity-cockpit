import { api } from '../../core/api';

export type RepairStatus = 'gemeld' | 'te_verzenden' | 'bij_hersteller' | 'terug' | 'geannuleerd';
export interface Repair {
  id: number; ref: string; brand: string; model: string | null; serial: string | null; defect: string; owner: string | null;
  location: string | null; status: RepairStatus; repairer_id: number | null; repairer_name: string | null; repairer_ref: string | null;
  note: string | null; return_note: string | null; reported_by: string | null; created_at: string; sent_at: string | null; returned_at: string | null;
  reminder_count: number; events?: { event: string; detail: string | null; author: string | null; at: string }[];
}
export interface Location { id: number; name: string; note: string | null }

export const STATUS_LABEL: Record<RepairStatus, string> = { gemeld: 'Gemeld', te_verzenden: 'Te verzenden', bij_hersteller: 'Bij hersteller', terug: 'Teruggekomen', geannuleerd: 'Geannuleerd' };
export const STATUS_TONE: Record<RepairStatus, 'orange' | 'blue' | 'grey' | 'green'> = { gemeld: 'orange', te_verzenden: 'blue', bij_hersteller: 'blue', terug: 'green', geannuleerd: 'grey' };

export const listRepairs = (q = '', all = false) => api<Repair[]>(`/api/herstel/repairs?${new URLSearchParams({ ...(all ? { status: 'all' } : {}), ...(q ? { q } : {}) })}`);
export const getRepair = (id: number) => api<Repair>(`/api/herstel/repairs/${id}`);
export const createRepair = (b: Partial<Repair>) => api<Repair>('/api/herstel/repairs', { body: b });
export const updateRepair = (id: number, b: Record<string, unknown>) => api<Repair>(`/api/herstel/repairs/${id}`, { body: b });
export const listLocations = () => api<Location[]>('/api/herstel/locations');
export const repairConfig = () => api<{ config: { reminderAfterDays: number } }>('/api/herstel/config');

export const locationLabel = (locs: Location[], name: string | null) => {
  if (!name) return '—';
  const l = locs.find((x) => x.name === name);
  return l && l.note ? `${l.name} (${l.note})` : name;
};
