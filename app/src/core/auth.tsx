import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, onUnauthorized } from './api';
import { getToken, setToken } from './config';

export type Role = 'admin' | 'supervisor' | 'user';
export interface User { id: number; name: string; email: string; role: Role }

interface AuthState {
  user: User | null;
  loading: boolean;
  error: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}
const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadMe = useCallback(async () => {
    if (!getToken()) { setUser(null); setLoading(false); return; }
    try { setUser((await api<{ user: User }>('/api/auth/me')).user); setError(null); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) { setToken(null); setUser(null); }
      else setError((e as Error).message);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void loadMe(); }, [loadMe]);
  useEffect(() => onUnauthorized(() => { setToken(null); setUser(null); }), []);

  const login = async (email: string, password: string) => {
    const r = await api<{ token: string; user: User }>('/api/auth/login', { body: { email, password } });
    setToken(r.token); setUser(r.user); setError(null);
  };
  const logout = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* offline: lokaal toch afmelden */ }
    setToken(null); setUser(null);
  };
  return <Ctx.Provider value={{ user, loading, error, login, logout }}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth buiten AuthProvider');
  return v;
}
