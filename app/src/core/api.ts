import { apiBase, getToken } from './config';

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
/** Wordt opgeroepen bij een 401 (sessie verlopen) -> aanmeldscherm. */
export function onUnauthorized(fn: Listener): () => void { unauthorizedListeners.add(fn); return () => unauthorizedListeners.delete(fn); }

/** Aanvraag naar de cockpit-backend, met het aanmeldtoken. */
export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; raw?: Blob; contentType?: string; signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (opts.raw) { body = opts.raw; headers['Content-Type'] = opts.contentType || opts.raw.type || 'application/octet-stream'; }
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['Content-Type'] = 'application/json'; }
  let res: Response;
  try {
    res = await fetch(apiBase() + path, { method: opts.method || (body ? 'POST' : 'GET'), headers, body, signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError('Geen verbinding met de server. Controleer je internet en probeer opnieuw.', 0);
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) unauthorizedListeners.forEach((fn) => fn());
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => ({})) : null;
  if (!res.ok) throw new ApiError((data && (data as { error?: string }).error) || `Fout ${res.status}`, res.status);
  return data as T;
}

/** Beeld ophalen met token (een <img src> kan geen header meesturen) -> object-URL. */
const blobCache = new Map<string, Promise<string>>();
export function authedImage(path: string): Promise<string> {
  const hit = blobCache.get(path);
  if (hit) return hit;
  const p = (async () => {
    const token = getToken();
    const res = await fetch(apiBase() + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new ApiError(`Foto laden mislukt (${res.status})`, res.status);
    return URL.createObjectURL(await res.blob());
  })();
  p.catch(() => blobCache.delete(path));
  blobCache.set(path, p);
  return p;
}
