import { api } from '../../core/api';

export interface Material { desc: string; qty: number }
export interface WorkOrder {
  id: number; ref: string; source: 'interventie' | 'planning'; interventionId: number | null; eventId: string | null;
  date: string; start: string | null; end: string | null; customer: string | null; title: string | null; projectTitle: string | null;
  text: string; hours: number; travel: boolean; materials: Material[]; followUp: boolean; technicians: string | null;
  signatureName: string | null; hasSignature: boolean; createdBy: string | null; createdAt: string; updatedBy: string | null; updatedAt: string;
}
export interface Appointment {
  eventId: string; title: string; date: string; start: string | null; end: string | null; customer: string | null;
  technicians: string | null; mine: boolean; workOrderId: number | null; interventionId: number | null;
}
export interface EventInfo {
  eventId: string; title: string; description: string; date: string; start: string | null; end: string | null; customer: string | null;
  projectTitle: string | null; technicians: string | null; interventionId: number | null;
}
export const myAppointments = (all = false) => api<Appointment[]>(`/api/werk/werkbonnen/afspraken${all ? '?all=1' : ''}`);
export const getForEvent = (eventId: string) => api<{ event: EventInfo; workOrder: WorkOrder | null }>(`/api/werk/werkbonnen/afspraak/${encodeURIComponent(eventId)}`);
export const saveForEvent = (eventId: string, body: Record<string, unknown>) => api<{ ok: boolean; id: number; ref: string; created: boolean }>(`/api/werk/werkbonnen/afspraak/${encodeURIComponent(eventId)}`, { body });
export const recentWorkOrders = () => api<WorkOrder[]>('/api/werk/werkbonnen?limit=30');
export const pdfPath = (id: number) => `/api/werk/werkbonnen/${id}/pdf`;
