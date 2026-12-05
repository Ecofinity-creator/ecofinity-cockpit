import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';

/** Eenvoudige hash-router (#/pad): werkt op GitHub Pages zonder serverinstellingen. */
export function currentPath(): string { return (location.hash.replace(/^#/, '') || '/').split('?')[0]; }
export function navigate(path: string, replace = false): void {
  if (replace) location.replace(`#${path}`); else location.hash = path;
}
export function back(fallback = '/'): void {
  if (history.length > 1) history.back(); else navigate(fallback, true);
}
export function usePath(): string {
  const [path, setPath] = useState(currentPath());
  useEffect(() => {
    const on = () => { setPath(currentPath()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return path;
}
/** '/herstellingen/:id' tegen '/herstellingen/12' -> { id: '12' } of null. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/').filter(Boolean); const b = path.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].startsWith(':')) out[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return out;
}
export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return <a href={`#${to}`} className={className} onClick={(e: MouseEvent) => { e.preventDefault(); navigate(to); }}>{children}</a>;
}
