import { useEffect, useState, type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { back } from './router';

export function Page({ title, sub, backTo, lead, actions, children }: { title: string; lead?: ReactNode; sub?: ReactNode; backTo?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <header className="topbar">
        {backTo !== undefined ? <button className="iconbtn" aria-label="Terug" onClick={() => back(backTo)}>‹</button> : <span className="iconbtn-spacer" />}
        {lead}
        <div className="topbar-title"><h1>{title}</h1>{sub ? <div className="topbar-sub">{sub}</div> : null}</div>
        <div className="topbar-actions">{actions}</div>
      </header>
      <main className="content">{children}</main>
    </div>
  );
}

export function Button({ variant = 'primary', busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'light'; busy?: boolean }) {
  return <button {...rest} className={`btn btn-${variant} ${rest.className || ''}`} disabled={rest.disabled || busy}>{busy ? 'Bezig…' : children}</button>;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="field"><span className="field-label">{label}</span>{children}{hint ? <span className="field-hint">{hint}</span> : null}</label>;
}
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={`input ${p.className || ''}`} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={`input ${p.className || ''}`} />;
export const TextArea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={`input ${p.className || ''}`} />;

export function Card({ children, onClick, tone }: { children: ReactNode; onClick?: () => void; tone?: 'late' | 'warn' }) {
  return <div className={`card ${onClick ? 'card-click' : ''} ${tone ? `card-${tone}` : ''}`} onClick={onClick} role={onClick ? 'button' : undefined}>{children}</div>;
}
export function Badge({ tone = 'grey', children }: { tone?: 'grey' | 'green' | 'blue' | 'orange' | 'red'; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
export const Spinner = ({ text = 'Laden…' }: { text?: string }) => <div className="spinner"><span className="spin" />{text}</div>;
export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;
export function ErrorBox({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  if (!error) return null;
  return <div className="errorbox">{error}{onRetry ? <button className="linkbtn" onClick={onRetry}>Opnieuw</button> : null}</div>;
}
export function Notice({ children, tone = 'ok' }: { children: ReactNode; tone?: 'ok' | 'warn' }) {
  return <div className={`notice notice-${tone}`}>{children}</div>;
}
export function Row({ k, children }: { k: string; children: ReactNode }) {
  return <div className="row"><span className="row-k">{k}</span><span className="row-v">{children}</span></div>;
}

/** Onderblad (modaal van onderaan), bv. voor "Teruggekomen". */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', on); return () => window.removeEventListener('keydown', on);
  }, [onClose]);
  return (
    <div className="sheet-back" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head"><h2>{title}</h2><button className="iconbtn" aria-label="Sluiten" onClick={onClose}>×</button></div>
        {children}
      </div>
    </div>
  );
}

/** Kleine "toast" bovenaan die na enkele seconden verdwijnt. */
export function useToast(): [ReactNode, (msg: string, tone?: 'ok' | 'warn') => void] {
  const [t, setT] = useState<{ msg: string; tone: 'ok' | 'warn'; key: number } | null>(null);
  useEffect(() => { if (!t) return undefined; const h = setTimeout(() => setT(null), 3500); return () => clearTimeout(h); }, [t]);
  return [t ? <div key={t.key} className={`toast toast-${t.tone}`}>{t.msg}</div> : null, (msg, tone = 'ok') => setT({ msg, tone, key: Date.now() })];
}
