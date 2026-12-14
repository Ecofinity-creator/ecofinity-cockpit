import { apiBase, getToken } from './config';
import { ApiError } from './api';

/** PDF ophalen met token en openen (een gewone link kan geen header meesturen). */
export async function openPdf(path: string): Promise<void> {
  const w = window.open('', '_blank');
  try {
    const token = getToken();
    const res = await fetch(apiBase() + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      throw new ApiError((d as { error?: string }).error || `PDF laden mislukt (${res.status})`, res.status);
    }
    const url = URL.createObjectURL(await res.blob());
    if (w) w.location.href = url; else location.href = url;
  } catch (e) {
    if (w) w.close();
    throw e;
  }
}
