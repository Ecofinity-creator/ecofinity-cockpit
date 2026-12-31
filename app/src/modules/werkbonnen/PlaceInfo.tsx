import { useEffect, useState } from 'react';
import { navigate } from '../../core/router';
import { Button } from '../../core/ui';
import { getPlace, type Place } from './api';

const route = (address: string) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`;

/** Adres (tik = route), telefoon en de werfinfo van het project (zelfde pagina als de QR-code op het materiaal). */
export function PlaceInfo({ eventId }: { eventId: string }) {
  const [p, setP] = useState<Place | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => { setFailed(false); getPlace(eventId).then(setP).catch(() => setFailed(true)); };
  useEffect(() => { setP(null); load(); }, [eventId]);
  if (failed) return <div className="muted small" style={{ marginTop: 8 }}>Adres kon niet geladen worden. <button className="linkbtn" onClick={load}>Opnieuw</button></div>;
  if (!p) return <div className="muted small" style={{ marginTop: 8 }}>Adres laden…</div>;
  return (
    <div className="place">
      {p.address ? <a className="btn btn-light btn-block place-address" href={route(p.address)} target="_blank" rel="noreferrer"><span>📍</span><span>{p.address}<small>Tik voor de route</small></span></a> : null}
      {p.other ? <a className="small" href={route(p.other)} target="_blank" rel="noreferrer">Leveradres op de klantfiche: {p.other}</a> : null}
      {p.error ? <div className="muted small">{p.error} <button className="linkbtn" onClick={load}>Opnieuw</button></div> : null}
      {p.phones.slice(0, 2).map((t) => <a key={t.number} className="btn btn-light btn-block" href={`tel:${t.number.replace(/[^\d+]/g, '')}`}>📞 {t.number}</a>)}
      {p.projectId ? <Button variant="light" className="btn-block" onClick={() => navigate(`/project/${encodeURIComponent(p.projectId!)}`)}>📦 Materiaal, plannen en foto's</Button> : null}
    </div>
  );
}
