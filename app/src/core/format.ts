export const todayIso = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date());
export function fmtDate(d?: string | null): string {
  if (!d) return '—';
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T12:00:00`) : new Date(d);
  return dt.toLocaleDateString('nl-BE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
/** vandaag, morgen, of "maandag 04/01/2027" */
export function dayLabel(date: string, today: string): string {
  const days = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 864e5);
  if (days === 0) return 'vandaag';
  if (days === 1) return 'morgen';
  return `${new Date(`${date}T12:00:00`).toLocaleDateString('nl-BE', { weekday: 'long' })} ${fmtDate(date)}`;
}
export function fmtDateTime(d?: string | null): string {
  return d ? new Date(d).toLocaleString('nl-BE', { dateStyle: 'short', timeStyle: 'short' }) : '—';
}
export function daysSince(d?: string | null): number | null {
  return d ? Math.floor((Date.now() - new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00` : d).getTime()) / 864e5) : null;
}
export const isoDay = (d?: string | null): string | null => (d ? String(d).slice(0, 10) : null);
