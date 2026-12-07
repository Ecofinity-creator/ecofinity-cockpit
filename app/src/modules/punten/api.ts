import { api } from '../../core/api';

export interface Attempt { at: string; by: string | null; note: string }
export interface Point {
  id: number; projectId: string; customerKey: string; customer: string; text: string; material: string | null;
  status: 'open' | 'opgelost' | 'geschrapt'; source: string | null; attempts: Attempt[]; createdBy: string | null; createdAt: string;
  closedBy: string | null; closedAt: string | null; closedNote: string | null; projectTitle: string | null; photos?: number;
}
export interface Visit { eventId: string; customerKey: string; title: string | null; date: string | null; start: string | null; users: string | null; userIds: string[]; remindedAt: string | null }
export interface CustomerRow { customerKey: string; customer: string; open: number; withMaterial: number; oldest: string; nextVisit: Visit | null }
export interface Overview { today: string; soon: CustomerRow[]; customers: CustomerRow[] }
export interface CustomerPoints { customerKey: string; customer: string | null; points: Point[]; projects: { projectId: string; title: string }[]; visits: Visit[] }
export interface ProjectPoints { customerKey: string | null; points: Point[]; otherProjects: Point[]; visits: Visit[] }
export type Outcome = 'opgelost' | 'niet-opgelost' | 'geschrapt' | 'heropen';

export const getOverview = () => api<Overview>('/api/werk/punten/overzicht');
export const getCustomer = (key: string) => api<CustomerPoints>(`/api/werk/punten/klant/${encodeURIComponent(key)}`);
export const getProjectPoints = (projectId: string) => api<ProjectPoints>(`/api/werk/punten/project/${encodeURIComponent(projectId)}`);
export const resolvePoint = (id: number, outcome: Outcome, note: string | null) => api<{ ok: boolean }>(`/api/werk/punten/${id}/afvinken`, { body: { outcome, note } });
export const updatePoint = (id: number, b: { text?: string; material?: string | null }) => api<{ ok: boolean }>(`/api/werk/punten/${id}`, { body: b });
export const customerPath = (key: string) => `/punten/klant/${encodeURIComponent(key)}`;
