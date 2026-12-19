import { api } from '../../core/api';

export interface Block { key: string; label: string; always: boolean; types: string[] }
export interface Question { id: string; block: string; text: string; stop: boolean; active: boolean }
export interface Checklist { version: number; blocks: Block[]; questions: Question[] }
export interface LmraProject { projectId: string | null; eventId?: string | null; dealId: string | null; customer: string; title: string; installDate: string | null; start: string | null; users: string | null; typeKeys: string[]; blocks: string[]; mine?: boolean }
export type Answer = { answer?: 'ja' | 'nee' | 'nvt'; measure?: string; resolved?: boolean };
export interface Assessment { id: number; project_id: string; customer: string; project_title: string; result: Result; team: { name: string }[]; created_by: string | null; performed_at: string; pdf_url: string | null; pdf_error: string | null; note_at: string | null; note_error: string | null }
export type Result = 'ok' | 'measures' | 'stop';
export const RESULT: Record<Result, { label: string; tone: 'green' | 'orange' | 'red'; icon: string }> = {
  ok: { label: 'Veilig, start', tone: 'green', icon: '✅' },
  measures: { label: 'Start met maatregelen', tone: 'orange', icon: '🟠' },
  stop: { label: 'STOP – niet starten', tone: 'red', icon: '🛑' },
};

export const getChecklist = () => api<Checklist>('/api/werk/lmra/checklist');
export const lmraForEvent = (eventId: string) => api<LmraProject>(`/api/werk/lmra/event/${encodeURIComponent(eventId)}`);
export const findProjects = (q = '') => api<{ mine: LmraProject[]; others: LmraProject[] }>(`/api/werk/lmra/projects${q ? `?q=${encodeURIComponent(q)}` : ''}`);
/** Enkel de risicoanalyses van vandaag (om na te kijken of er voor een werf al een is). */
export const listAssessments = () => api<Assessment[]>('/api/werk/lmra?today=1&limit=60');
export const submitAssessment = (b: unknown) => api<{ id: number; result: Result; duplicate: boolean }>('/api/werk/lmra', { body: b });

/** Zelfde beoordeling als op de server, om het resultaat al te tonen vóór het versturen. */
export function evaluate(questions: Question[], answers: Record<string, Answer>): { result: Result; open: Question[]; missing: Question[] } {
  let result: Result = 'ok';
  const open: Question[] = []; const missing: Question[] = [];
  for (const q of questions) {
    const a = answers[q.id] || {};
    if (!a.answer) { open.push(q); continue; }
    if (a.answer !== 'nee') continue;
    const m = (a.measure || '').trim();
    if (q.stop) {
      if (a.resolved) { if (!m) missing.push(q); else if (result === 'ok') result = 'measures'; } else result = 'stop';
    } else if (!m) missing.push(q); else if (result === 'ok') result = 'measures';
  }
  return { result, open, missing };
}
