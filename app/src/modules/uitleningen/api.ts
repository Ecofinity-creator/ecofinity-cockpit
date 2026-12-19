import { api } from '../../core/api';
import { isoDay, todayIso } from '../../core/format';

export interface Loan {
  id: number; customer_type: string | null; customer_id: string | null; customer_name: string; customer_phone: string | null; customer_address: string | null;
  customer_email: string | null; item: string; taken_from: string | null; loaned_on: string; expected_back: string | null; returned_on: string | null; note: string | null;
  loaned_by_id: string | null; loaned_by_name: string | null; received_by_name: string | null; reminders_enabled: boolean; reminder_count: number; created_at: string;
  confirmation?: { sent: boolean; to?: string[] | null; error?: string; reason?: string | null };
}
export interface Customer { type: 'contact' | 'company' | null; id: string | null; name: string; phone?: string | null; email?: string | null; address?: string | null; suggested?: boolean }
export interface Employee { id: string; name: string }

export const listLoans = (all = false) => api<Loan[]>(`/api/werk/loans${all ? '?status=all' : ''}`);
export const getLoan = (id: number) => api<Loan>(`/api/werk/loans/${id}`);
export const createLoan = (b: Record<string, unknown>) => api<Loan>('/api/werk/loans', { body: b });
export const updateLoan = (id: number, b: Record<string, unknown>) => api<Loan>(`/api/werk/loans/${id}`, { body: b });
export const searchCustomers = (q: string) => api<Customer[]>(`/api/werk/customers?q=${encodeURIComponent(q)}`);
export const listEmployees = () => api<Employee[]>('/api/werk/users');
export { listLocations } from '../herstellingen/api';
/** Keuzelijst 'genomen uit': locaties van Herstellingen (bestelwagens…) + magazijn. */
export function placeOptions(locs: { name: string; note?: string | null }[], cur?: string | null) {
  const out = locs.map((l) => ({ v: l.name, t: l.note ? `${l.name} — ${l.note}` : l.name }));
  if (!out.some((x) => /magazijn/i.test(x.v))) out.unshift({ v: 'Magazijn', t: 'Magazijn' });
  if (cur && !out.some((x) => x.v === cur)) out.push({ v: cur, t: cur });
  return out;
}
export const loanMailConfig = () => api<{ configured: boolean; config: { confirmEnabled: boolean } }>('/api/werk/loan-reminders/config');

export type LoanState = 'back' | 'late' | 'soon' | 'open';
export function loanState(l: Loan): LoanState {
  if (l.returned_on) return 'back';
  const due = isoDay(l.expected_back);
  if (!due) return 'open';
  const t = todayIso();
  if (due < t) return 'late';
  const soon = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  return due <= soon ? 'soon' : 'open';
}
/** Medewerker die bij de aangemelde gebruiker hoort (zelfde naam, of zelfde voornaam). */
export function matchEmployee(list: Employee[], name?: string | null): string {
  const me = (name || '').trim().toLowerCase();
  if (!me) return '';
  const hit = list.find((u) => u.name.toLowerCase() === me) || list.find((u) => u.name.toLowerCase().startsWith(me.split(' ')[0]));
  return hit ? hit.id : '';
}
