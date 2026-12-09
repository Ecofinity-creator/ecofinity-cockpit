import { api } from '../../core/api';

export interface Chore {
  id: number; customer_name: string; customer_phone: string | null; customer_address: string | null; description: string; note: string | null;
  urgency: 'normaal' | 'dringend'; status: 'open' | 'ingepland' | 'afgewerkt' | 'geannuleerd'; planned_date: string | null;
  work_type_id: number | null; work_type_name: string | null; open_points_key: string | null; created_by: string | null; created_at: string;
}
/** Enkel de werkjes van mijn soorten werk (en die zonder soort). */
export const myChores = () => api<Chore[]>('/api/werk/werkjes?mine=1');
/** Alle openstaande werkjes (supervisor/beheerder; de server beperkt dit voor gewone gebruikers). */
export const allChores = () => api<Chore[]>('/api/werk/werkjes');
export const finishChore = (c: Chore, note: string) =>
  api<Chore>(`/api/werk/werkjes/${c.id}`, { body: { status: 'afgewerkt', ...(note.trim() ? { note: [c.note, note.trim()].filter(Boolean).join('\n') } : {}) } });
