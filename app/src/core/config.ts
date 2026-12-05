/** Zelfde sleutels als de cockpit: wie in de cockpit is aangemeld op dit toestel, is dat ook in de app. */
export const API_BASE_KEY = 'ecofinity_cockpit_api_base';
export const TOKEN_KEY = 'ecofinity_cockpit_token';
export const DEFAULT_API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) || 'https://ecofinity-cockpit-backend.onrender.com';

export function apiBase(): string {
  try { return (localStorage.getItem(API_BASE_KEY) || DEFAULT_API_BASE).replace(/\/+$/, ''); } catch { return DEFAULT_API_BASE; }
}
export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(t: string | null): void {
  try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* privénavigatie */ }
}
