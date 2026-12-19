import { api } from '../../core/api';

export type ReturnStatus = 'aangemaakt' | 'aangemeld' | 'opgehaald' | 'afgehandeld' | 'geannuleerd';
export interface SupplierReturn {
  id: number; ref: string; supplier_id: number | null; supplier_name: string; item: string; article_no: string | null; quantity: string | number;
  serial: string | null; reason_type: string; reason: string | null; desired_outcome: string; order_ref: string | null; customer: string | null; note: string | null;
  status: ReturnStatus; supplier_rma: string | null; pickup_planned_on: string | null; carrier: string | null; return_note_no: string | null;
  outcome: string | null; credit_note_no: string | null; credit_amount?: string | number | null; credit_date: string | null;
  replacement_delivered_on: string | null; replacement_serial: string | null; outcome_note: string | null;
  created_by: string | null; created_at: string; announced_at: string | null; picked_up_at: string | null; reminder_count: number;
  events?: { event: string; detail: string | null; author: string | null; at: string }[];
}
export interface Supplier { id: number; name: string; kind: string }

export const STATUS_LABEL: Record<ReturnStatus, string> = { aangemaakt: 'Aangemaakt', aangemeld: 'Aangemeld', opgehaald: 'Opgehaald', afgehandeld: 'Afgehandeld', geannuleerd: 'Geannuleerd' };
export const STATUS_TONE: Record<ReturnStatus, 'orange' | 'blue' | 'grey' | 'green'> = { aangemaakt: 'orange', aangemeld: 'blue', opgehaald: 'blue', afgehandeld: 'green', geannuleerd: 'grey' };
export const REASONS: Record<string, string> = { defect: 'Defect', verkeerd: 'Verkeerd geleverd', teveel: 'Te veel besteld', beschadigd: 'Beschadigd geleverd', andere: 'Andere' };
export const DESIRED: Record<string, string> = { onbekend: 'Nog te bepalen', creditnota: 'Creditnota', vervanging: 'Vervangtoestel' };
export const OUTCOMES: Record<string, string> = { creditnota: 'Creditnota', vervanging: 'Vervangtoestel', geweigerd: 'Geweigerd' };
export const OPEN: ReturnStatus[] = ['aangemaakt', 'aangemeld', 'opgehaald'];

export const listReturns = (q = '', all = false) => api<SupplierReturn[]>(`/api/retours/returns?${new URLSearchParams({ ...(all ? { status: 'all' } : {}), ...(q ? { q } : {}) })}`);
export const getReturn = (id: number) => api<SupplierReturn>(`/api/retours/returns/${id}`);
export const createReturn = (b: Record<string, unknown>) => api<SupplierReturn>('/api/retours/returns', { body: b });
export const updateReturn = (id: number, b: Record<string, unknown>) => api<SupplierReturn>(`/api/retours/returns/${id}`, { body: b });
export const scanReturn = (code: string) => api<SupplierReturn>(`/api/retours/scan/${encodeURIComponent(code)}`);
export const listSuppliers = () => api<Supplier[]>('/api/retours/suppliers');
export const returnConfig = () => api<{ config: { reminderAfterDays: number; pickupWarnDays: number } }>('/api/retours/config');

export const qty = (q: string | number) => { const n = Number(q); return Number.isFinite(n) ? String(n).replace('.', ',') : '1'; };
