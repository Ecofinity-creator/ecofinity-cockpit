import { api } from '../../core/api';

export interface Material { desc: string; qty: number }
export interface WorkOrder {
  id: number; ref: string; source: 'interventie' | 'planning'; interventionId: number | null; eventId: string | null;
  date: string; start: string | null; end: string | null; customer: string | null; title: string | null; projectTitle: string | null;
  text: string; hours: number; travel: boolean; materials: Material[]; followUp: boolean; technicians: string | null;
  signatureName: string | null; hasSignature: boolean; createdBy: string | null; createdAt: string; updatedBy: string | null; updatedAt: string;
  nextTime?: { text: string; material: string; status: string; customerKey: string } | null;
}
export type VisitType = 'bezoek' | 'werk' | 'taak';
export const VISIT: Record<VisitType, { icon: string; label: string; needs: string }> = {
  bezoek: { icon: '🗣', label: 'Bezoek', needs: 'bezoeksverslag' },
  werk: { icon: '🔧', label: 'Werk', needs: 'werkbon + LMRA' },
  taak: { icon: '📋', label: 'Taak', needs: 'geen verslag' },
};
export interface Appointment {
  eventId: string; title: string; date: string; start: string | null; end: string | null; customer: string | null;
  technicians: string | null; mine: boolean; workOrderId: number | null; interventionId: number | null;
  visitType: VisitType | null; visitTypeSource: 'auto' | 'manual' | null; visitReportId: number | null;
  done?: boolean; report: boolean; reportMissing: boolean; lmraId: number | null;
}
export interface EventInfo {
  eventId: string; title: string; description: string; date: string; start: string | null; end: string | null; customer: string | null;
  projectTitle: string | null; technicians: string | null; interventionId: number | null;
  visitType?: VisitType | null; visitTypeSource?: 'auto' | 'manual' | null; visitTypeReason?: string | null;
  visitReportId?: number | null; lmraId?: number | null; dealId?: string | null;
}
export const myAppointments = (all = false) => api<Appointment[]>(`/api/werk/werkbonnen/afspraken${all ? '?all=1' : ''}`);
export const getForEvent = (eventId: string) => api<{ event: EventInfo; workOrder: WorkOrder | null; photoSetId?: number | null }>(`/api/werk/werkbonnen/afspraak/${encodeURIComponent(eventId)}`);
export const saveForEvent = (eventId: string, body: Record<string, unknown>) => api<{ ok: boolean; id: number; ref: string; created: boolean; nextError?: string }>(`/api/werk/werkbonnen/afspraak/${encodeURIComponent(eventId)}`, { body });
export const recentWorkOrders = () => api<WorkOrder[]>('/api/werk/werkbonnen?limit=30');
export const pdfPath = (id: number) => `/api/werk/werkbonnen/${id}/pdf`;

// ---------- startscherm: volgende afspraak ----------
export interface NextItem {
  eventId: string; title: string; description: string; date: string; start: string | null; end: string | null; customer: string | null;
  technicians: string | null; interventionId: number | null; visitType: VisitType | null; running: boolean; proposal: boolean; lmraId: number | null; reportMissing: boolean;
}
export interface NextInfo { today: string; current: NextItem | null; later: NextItem[]; missing: NextItem[] }
export interface AgendaItem {
  eventId: string; title: string; description: string; date: string; endDate: string; start: string | null; end: string | null; customer: string | null;
  technicians: string | null; interventionId: number | null; visitType: VisitType | null; proposal: boolean; projectId: string | null;
}
export interface AgendaInfo { today: string; days: { day: string; items: AgendaItem[] }[] }
export const getAgenda = (all = false) => api<AgendaInfo>(`/api/werk/werkbonnen/agenda${all ? '?all=1' : ''}`);
export interface Place { address: string | null; other: string | null; phones: { label: string; number: string }[]; projectId: string | null; projectTitle: string | null; error: string | null }
export const getNext = () => api<NextInfo>('/api/werk/werkbonnen/volgende');
export const getPlace = (eventId: string) => api<Place>(`/api/werk/werkbonnen/afspraak/${encodeURIComponent(eventId)}/plaats`);
/** Pagina van een afspraak: interventie, bezoeksverslag/taak of werkbon. */
export const eventPath = (a: { eventId: string; interventionId: number | null; visitType: VisitType | null }) => (a.interventionId ? `/interventies/${a.interventionId}`
  : a.visitType && a.visitType !== 'werk' ? `/verslagen/afspraak/${encodeURIComponent(a.eventId)}` : `/werkbonnen/afspraak/${encodeURIComponent(a.eventId)}`);

// ---------- soort afspraak + bezoeksverslagen ----------
export type FieldType = 'text' | 'textarea' | 'choice' | 'date' | 'yesno';
export interface TemplateField { id: string; label: string; type: FieldType; required: boolean; options: string[] }
export interface Template { key: string; label: string; fields: TemplateField[] }
export interface VisitReport {
  id: number; ref: string; eventId: string; templateKey: string; templateLabel: string;
  fields: { id: string; label: string; type: FieldType; value: string | null }[]; summary: string;
  date: string; customer: string | null; technicians: string | null; createdBy: string | null; createdAt: string;
  updatedBy: string | null; updatedAt: string; noteAt: string | null; noteError: string | null; followUpAt: string | null;
}
export interface VisitEvent extends EventInfo { requirements: { report: string | null; lmra: boolean }; workOrder: boolean; done?: boolean; doneBy?: string | null }
export const getVisit = (eventId: string) => api<{ event: VisitEvent; report: VisitReport | null; templates: Template[]; suggestedTemplate: string | null; photoSetId?: number | null }>(`/api/werk/verslagen/afspraak/${encodeURIComponent(eventId)}`);
export const saveVisit = (eventId: string, body: { templateKey: string; values: Record<string, string> }) => api<{ ok: boolean; id: number; ref: string; created: boolean; teamleader: { ok?: boolean; error?: string; skipped?: string } | null }>(`/api/werk/verslagen/afspraak/${encodeURIComponent(eventId)}`, { body });
export const setVisitType = (eventId: string, type: VisitType | null) => api<{ ok: boolean; visitType: VisitType }>(`/api/werk/verslagen/soort/${encodeURIComponent(eventId)}`, { body: { type } });
export const setTaskDone = (eventId: string, done: boolean) => api<{ ok: boolean; done: boolean; doneBy: string | null }>(`/api/werk/verslagen/klaar/${encodeURIComponent(eventId)}`, { body: { done } });
export const visitPdfPath = (id: number) => `/api/werk/verslagen/${id}/pdf`;
