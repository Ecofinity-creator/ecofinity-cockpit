import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, onUnauthorized } from './api';
import { getToken, NEXT_KEY, setToken } from './config';

export type Role = 'admin' | 'supervisor' | 'user';
export interface User { id: number; name: string; email: string; role: Role; mfa?: boolean; microsoft?: boolean }

/** Antwoord van /login of /login/mfa: een sessie, of eerst nog een tweede stap. */
export interface LoginResult {
  token?: string; user?: User; recoveryCodes?: string[];
  mfaRequired?: boolean; mfaSetup?: boolean; ticket?: string; qr?: string; secret?: string; otpauthUrl?: string;
}

interface AuthState {
  user: User | null;
  loading: boolean;
  error: string | null;
  /** Wachtwoord: geeft een tweede stap terug (code / koppelen), of meldt meteen aan. */
  login: (email: string, password: string) => Promise<LoginResult>;
  /** Code uit de authenticator-app (of herstelcode). Meldt nog niet aan: zie complete(). */
  loginMfa: (ticket: string, code: string) => Promise<LoginResult>;
  complete: (r: LoginResult) => void;
  microsoftError: string | null;
  logout: () => Promise<void>;
}
const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [microsoftError, setMicrosoftError] = useState<string | null>(null);

  const loadMe = useCallback(async () => {
    if (!getToken()) { setUser(null); setLoading(false); return; }
    try { setUser((await api<{ user: User }>('/api/auth/me')).user); setError(null); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) { setToken(null); setUser(null); }
      else setError((e as Error).message);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    // terug van "Aanmelden met Microsoft": ?ms_login=<eenmalige code> of ?ms_error=<melding>
    const qs = new URLSearchParams(location.search);
    const code = qs.get('ms_login'); const msErr = qs.get('ms_error');
    if (code || msErr) {
      qs.delete('ms_login'); qs.delete('ms_error');
      try { history.replaceState(null, '', location.pathname + (qs.toString() ? `?${qs}` : '') + location.hash); } catch { /* */ }
    }
    if (msErr) setMicrosoftError(msErr);
    void (async () => {
      if (code) {
        try { const r = await api<LoginResult>('/api/auth/microsoft/exchange', { body: { code } }); if (r.token) setToken(r.token); }
        catch (e) { setMicrosoftError((e as Error).message); }
      }
      await loadMe();
    })();
  }, [loadMe]);
  useEffect(() => onUnauthorized(() => { setToken(null); setUser(null); }), []);

  const complete = (r: LoginResult) => {
    if (!r.token || !r.user) return;
    setToken(r.token); setUser(r.user); setError(null); setMicrosoftError(null);
  };
  const login = async (email: string, password: string) => {
    const r = await api<LoginResult>('/api/auth/login', { body: { email, password } });
    if (r.token) complete(r);
    return r;
  };
  const loginMfa = (ticket: string, code: string) => api<LoginResult>('/api/auth/login/mfa', { body: { ticket, code } });
  const logout = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* offline: lokaal toch afmelden */ }
    try { localStorage.removeItem(NEXT_KEY); } catch { /* */ }
    setToken(null); setUser(null);
  };
  return <Ctx.Provider value={{ user, loading, error, login, loginMfa, complete, microsoftError, logout }}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth buiten AuthProvider');
  return v;
}
