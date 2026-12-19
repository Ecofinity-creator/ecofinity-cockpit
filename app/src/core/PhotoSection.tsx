import { useCallback, useEffect, useRef, useState } from 'react';
import { api, authedImage } from './api';
import { useAuth } from './auth';
import { deletePhoto, enqueuePhoto, listPhotos, onPhotoUploaded, resizePhoto, subscribeQueue, type Photo, type PhotoKind, type QueuedPhoto } from './photos';
import { fmtDateTime } from './format';

function Thumb({ path, onClick }: { path: string; onClick?: () => void }) {
  const [src, setSrc] = useState<string | null>(null); const [err, setErr] = useState(false);
  useEffect(() => { let on = true; authedImage(path).then((u) => on && setSrc(u)).catch(() => on && setErr(true)); return () => { on = false; }; }, [path]);
  return <button className="thumb" onClick={onClick} type="button">{src ? <img src={src} alt="" /> : <span className="thumb-ph">{err ? '⚠' : '…'}</span>}</button>;
}
function LocalThumb({ blob, state }: { blob: Blob; state: string }) {
  const [src] = useState(() => URL.createObjectURL(blob));
  useEffect(() => () => URL.revokeObjectURL(src), [src]);
  return <div className="thumb thumb-local"><img src={src} alt="" /><span className="thumb-state">{state}</span></div>;
}

/** Knoppen om een foto te nemen of te kiezen. onPick krijgt de verkleinde foto's. */
export function PhotoPicker({ onPick, label = 'Foto nemen' }: { onPick: (blobs: Blob[]) => void; label?: string }) {
  const cam = useRef<HTMLInputElement>(null); const gal = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const handle = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setBusy(true); setErr(null);
    try { onPick(await Promise.all([...files].slice(0, 10).map(resizePhoto))); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
    if (cam.current) cam.current.value = ''; if (gal.current) gal.current.value = '';
  };
  return (
    <div>
      <div className="photo-buttons">
        <button type="button" className="btn btn-light" disabled={busy} onClick={() => cam.current?.click()}>📷 {busy ? 'Verwerken…' : label}</button>
        <button type="button" className="btn btn-light" disabled={busy} onClick={() => gal.current?.click()}>🖼 Uit galerij</button>
      </div>
      <input ref={cam} type="file" accept="image/*" capture="environment" hidden onChange={(e) => void handle(e.target.files)} />
      <input ref={gal} type="file" accept="image/*" multiple hidden onChange={(e) => void handle(e.target.files)} />
      {err ? <div className="field-hint err">{err}</div> : null}
    </div>
  );
}

/**
 * Foto's bij een afspraak, nog vóór het bezoeksverslag of de werkbon bestaat (bv. bij de klant nemen,
 * het verslag later op de pc schrijven). Ze verhuizen mee zodra het verslag/de werkbon bewaard wordt.
 */
export function EventPhotos({ eventId, setId, label, info, title = "Foto's" }: { eventId: string; setId: number | null | undefined; label: string; info: { title?: string | null; customer?: string | null; date?: string | null }; title?: string }) {
  const [id, setIdState] = useState<number | null>(setId || null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setIdState(setId || null); }, [setId]);
  if (id) return <PhotoSection kind="afspraak" entityId={id} label={label} title={title} />;
  const pick = async (blobs: Blob[]) => {
    setErr(null);
    try {
      const r = await api<{ id: number }>(`/api/fotos/afspraak-set/${encodeURIComponent(eventId)}`, { body: info });
      setIdState(r.id);
      blobs.forEach((b) => void enqueuePhoto('afspraak', r.id, label, b));
    } catch (e) { setErr(navigator.onLine ? (e as Error).message : 'Geen verbinding: probeer de eerste foto opnieuw zodra je bereik hebt.'); }
  };
  return (
    <section className="section">
      <h3 className="section-title">{title}</h3>
      <div className="muted small" style={{ marginBottom: 6 }}>Neem ze nu; het verslag of de werkbon kan later (ook op de pc). De foto's komen er automatisch bij.</div>
      <PhotoPicker onPick={(b) => void pick(b)} />
      {err ? <div className="field-hint err">{err}</div> : null}
    </section>
  );
}

/** Foto's van een herstelling/uitlening: bestaande, wachtrij (nog te uploaden) en toevoegen. */
export function PhotoSection({ kind, entityId, label, title = "Foto's", captionHint }: { kind: PhotoKind; entityId: number; label: string; title?: string; captionHint?: string }) {
  const { user } = useAuth();
  const [photos, setPhotos] = useState<Photo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<QueuedPhoto[]>([]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Photo | null>(null);
  const load = useCallback(() => { listPhotos(kind, entityId).then((p) => { setPhotos(p); setError(null); }).catch((e) => setError((e as Error).message)); }, [kind, entityId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => subscribeQueue((items, b) => { setPending(items.filter((x) => x.kind === kind && x.entityId === entityId)); setBusy(b); }), [kind, entityId]);
  useEffect(() => onPhotoUploaded((k, id) => { if (k === kind && id === entityId) load(); }), [kind, entityId, load]);
  const canDelete = (p: Photo) => !!user && (user.role !== 'user' || user.name === p.created_by);
  return (
    <section className="section">
      <h3 className="section-title">{title}{photos ? <span className="muted"> ({photos.length + pending.length})</span> : null}</h3>
      {error ? <div className="field-hint err">{error}</div> : null}
      <div className="thumbs">
        {(photos || []).map((p) => <Thumb key={p.id} path={`/api/fotos/foto/${p.id}?size=medium`} onClick={() => setOpen(p)} />)}
        {pending.map((q) => <LocalThumb key={q.id} blob={q.blob} state={q.error ? '⚠ fout' : busy ? 'uploaden…' : 'wacht op netwerk'} />)}
      </div>
      {pending.some((q) => q.error) ? <div className="field-hint err">Een foto kon niet opgeslagen worden: {pending.find((q) => q.error)?.error} — zie "Wachtrij" op het beginscherm.</div> : null}
      <PhotoPicker onPick={(blobs) => blobs.forEach((b) => void enqueuePhoto(kind, entityId, label, b, captionHint || null))} label="Foto nemen" />
      {open ? (
        <div className="lightbox" onClick={() => setOpen(null)}>
          <Big path={`/api/fotos/foto/${open.id}?size=large`} />
          <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <span>{open.caption ? `${open.caption} · ` : ''}{fmtDateTime(open.created_at)}{open.created_by ? ` · ${open.created_by}` : ''}</span>
            {canDelete(open) ? <button className="btn btn-danger" onClick={async () => { if (!confirm('Deze foto verwijderen?')) return; try { await deletePhoto(open.id); setOpen(null); load(); } catch (e) { alert((e as Error).message); } }}>Verwijderen</button> : null}
            <button className="btn btn-light" onClick={() => setOpen(null)}>Sluiten</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
function Big({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { let on = true; authedImage(path).then((u) => on && setSrc(u)).catch(() => {}); return () => { on = false; }; }, [path]);
  return src ? <img className="lightbox-img" src={src} alt="" /> : <div className="spinner light"><span className="spin" />Laden…</div>;
}
