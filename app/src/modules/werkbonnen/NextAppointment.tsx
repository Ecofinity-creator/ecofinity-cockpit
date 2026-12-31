import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Card, ErrorBox, Spinner } from '../../core/ui';
import { Link, navigate } from '../../core/router';
import { fmtDate, todayIso } from '../../core/format';
import { useAuth } from '../../core/auth';
import { NEXT_KEY } from '../../core/config';
import { PlaceInfo } from './PlaceInfo';
import { eventPath, getNext, VISIT, type NextInfo, type NextItem } from './api';

const REFRESH_MS = 60 * 1000;
const ACTION: Record<string, string> = { werk: '📝 Werkbon openen', bezoek: '🗣 Bezoeksverslag openen', taak: '📋 Taak openen' };

function dayLabel(date: string, today: string): string {
  const days = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 864e5);
  if (days <= 0) return 'vandaag';
  if (days === 1) return 'morgen';
  const wd = new Date(`${date}T12:00:00`).toLocaleDateString('nl-BE', { weekday: 'long' });
  return `${wd} ${fmtDate(date)}`;
}
const hours = (a: NextItem) => (a.start ? `${a.start}${a.end ? `–${a.end}` : ''}` : '');

/** Bewaarde stand van vandaag, van deze gebruiker en enkel als de afspraak nog niet voorbij is. */
function readSaved(userId: number | undefined): NextInfo | null {
  try {
    const x = JSON.parse(localStorage.getItem(NEXT_KEY) || 'null') as { userId: number; d: NextInfo } | null;
    if (!x || !userId || x.userId !== userId || x.d.today !== todayIso()) return null;
    const a = x.d.current; const hm = new Date().toLocaleTimeString('nl-BE', { timeZone: 'Europe/Brussels', hour: '2-digit', minute: '2-digit' });
    return a && a.date === x.d.today && a.end && a.end <= hm ? null : x.d;
  } catch { return null; }
}

/** Bovenaan het startscherm: de afspraak die nu loopt of de eerstvolgende; schuift vanzelf door in de loop van de dag. */
export function NextAppointment() {
  const { user } = useAuth();
  const [d, setD] = useState<NextInfo | null>(() => readSaved(user?.id));
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const load = () => {
    if (busy.current) return;
    busy.current = true;
    getNext().then((r) => { setD(r); setError(null); try { localStorage.setItem(NEXT_KEY, JSON.stringify({ userId: user?.id, d: r })); } catch { /* */ } }).catch((e) => setError((e as Error).message)).finally(() => { busy.current = false; });
  };
  useEffect(() => {
    load();
    const tick = () => { if (document.visibilityState === 'visible') load(); };
    const h = setInterval(tick, REFRESH_MS);
    document.addEventListener('visibilitychange', tick); // app terug naar voor gehaald
    return () => { clearInterval(h); document.removeEventListener('visibilitychange', tick); };
  }, []);

  if (!d) return error ? <ErrorBox error={`Je volgende afspraak kon niet geladen worden: ${error}`} onRetry={load} /> : <Spinner text="Je volgende afspraak laden…" />;
  const a = d.current;
  return (
    <>
      {error ? <ErrorBox error="Geen verbinding: dit is de laatst geladen planning." onRetry={load} /> : null}
      {a ? (
        <section className="next">
          <div className="next-when">
            <span>{a.running ? `Nu bezig${a.end ? ` · tot ${a.end}` : ''}` : `Volgende afspraak · ${dayLabel(a.date, d.today)} ${hours(a)}`}</span>
            {a.visitType ? <Badge tone="blue">{VISIT[a.visitType].icon} {VISIT[a.visitType].label}</Badge> : null}
          </div>
          <div className="next-who">{a.customer || a.title}</div>
          {a.customer ? <div>{a.title}</div> : null}
          {a.proposal ? <div style={{ marginTop: 6 }}><Badge tone="orange">nog niet bevestigd door de klant</Badge></div> : null}
          {a.technicians ? <div className="muted small" style={{ marginTop: 4 }}>👷 {a.technicians}</div> : null}
          {a.description ? <div className="muted small clamp2" style={{ marginTop: 6 }}>{a.description}</div> : null}
          {a.customer || a.visitType !== 'taak' ? <PlaceInfo eventId={a.eventId} /> : null}
          <div className="next-buttons">
            {a.visitType === 'werk' && !a.interventionId && !a.lmraId && a.date === d.today ? <Button variant="ghost" className="btn-block" onClick={() => navigate(`/werf/nieuw?afspraak=${encodeURIComponent(a.eventId)}`)}>🦺 Risicoanalyse invullen</Button> : null}
            <Button className="btn-block" onClick={() => navigate(eventPath(a))}>{a.interventionId ? '🛠 Interventie openen' : ACTION[a.visitType || 'werk']}</Button>
          </div>
        </section>
      ) : <Card><b>Geen afspraken gepland</b><div className="muted small">Je staat de komende drie weken niet op de planning.</div></Card>}
      {a && d.later.length ? (
        <section className="section next-later">
          <h3 className="section-title">Daarna {dayLabel(a.date, d.today)}</h3>
          {d.later.map((x) => (
            <Card key={x.eventId} onClick={() => navigate(eventPath(x))}>
              <div className="card-top"><b>{x.customer || x.title}</b><span className="muted small">{hours(x)}</span></div>
              {x.customer ? <div className="muted small">{x.title}</div> : null}
            </Card>
          ))}
        </section>
      ) : null}
      {d.missing.slice(0, 3).map((x) => (
        <Card key={x.eventId} tone="late" onClick={() => navigate(eventPath(x))}>
          <div className="card-top"><b>⚠ {x.visitType === 'bezoek' ? 'Verslag' : 'Werkbon'} nog invullen</b><span className="muted small">{x.date === d.today ? 'vandaag' : fmtDate(x.date)}</span></div>
          <div className="muted small">{x.customer || x.title}</div>
        </Card>
      ))}
      {d.missing.length > 3 ? <p className="small"><Link to="/werkbonnen">En nog {d.missing.length - 3} die ontbreken</Link></p> : null}
    </>
  );
}
