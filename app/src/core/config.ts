/** Zelfde sleutels als de cockpit: wie in de cockpit is aangemeld op dit toestel, is dat ook in de app. */
export const API_BASE_KEY = 'ecofinity_cockpit_api_base';
/** Laatst geladen volgende afspraak: staat er meteen bij het openen, terwijl de nieuwe gegevens laden. */
export const NEXT_KEY = 'ecofinity_app_next';
export const TOKEN_KEY = 'ecofinity_cockpit_token';
export const DEFAULT_API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) || 'https://cockpit-api.ecofinity.eu';

export function apiBase(): string {
  try {
    const saved = localStorage.getItem(API_BASE_KEY);
    // verhuis dec 2026: het oude Render-adres stuurt enkel nog door
    if (saved && /ecofinity-cockpit-backend\.onrender\.com/i.test(saved)) { localStorage.setItem(API_BASE_KEY, DEFAULT_API_BASE); return DEFAULT_API_BASE; }
    return (saved || DEFAULT_API_BASE).replace(/\/+$/, '');
  } catch { return DEFAULT_API_BASE; }
}
export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(t: string | null): void {
  try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch { /* privénavigatie */ }
}
