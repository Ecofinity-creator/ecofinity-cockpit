import { api } from '../../core/api';

export interface WorkOrder {
  text: string; hours: number; travel: boolean; materials: { desc: string; qty: number }[]; followUp: boolean;
  signatureName: string | null; hasSignature?: boolean; by: string | null; at: string;
}
export interface Intervention {
  id: number; customer_name: string; customer_phone: string | null; customer_address: string | null; customer_email: string | null;
  description: string; note: string | null; urgency: 'normaal' | 'dringend'; status: 'open' | 'ingepland' | 'afgewerkt' | 'geannuleerd';
  planned_date: string | null; planned_start: string | null; planned_end: string | null; assigned_names: string | null;
  billing: 'te_bepalen' | 'garantie' | 'betalend' | 'regie'; device_brand: string | null; device_model: string | null; device_serial: string | null;
  install_date: string | null; project_title?: string | null; work_type_name: string | null; workorder: WorkOrder | null; created_at: string;
  warranty?: { until: string; inWarranty: boolean } | null;
}
export interface SaveResult {
  ok: boolean; status: string; followUp: boolean; nextError?: string;
  report?: { sent: boolean; to?: string[]; error?: string; skipped?: string };
  invoice?: { created: boolean; error?: string; reason?: string };
}
export const myInterventions = () => api<Intervention[]>('/api/werk/interventions?mine=1');
export const allInterventions = () => api<Intervention[]>('/api/werk/interventions');
export const getIntervention = (id: number) => api<Intervention>(`/api/werk/interventions/${id}/detail`);
export const saveWorkOrder = (id: number, body: Record<string, unknown>) => api<SaveResult>(`/api/werk/interventions/${id}/werkbon`, { body });
export const BILLING_LABEL: Record<string, string> = { te_bepalen: 'Facturatie te bepalen', garantie: 'Garantie', betalend: 'Betalend', regie: 'Via regieproject' };
