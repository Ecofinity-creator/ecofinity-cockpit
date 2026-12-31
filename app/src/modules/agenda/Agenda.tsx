import { useEffect, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { dayLabel } from '../../core/format';
import { eventPath, getAgenda, VISIT, type AgendaInfo, type AgendaItem } from '../werkbonnen/api';
import { PlaceInfo } from '../werkbonnen/PlaceInfo';

/** Agenda van de komende drie weken: vooruitkijken en materiaal klaarzetten voor de volgende dagen. */
export function Agenda() {
  const [all, setAll] = useState(false);
  const [d, setD] = useState<AgendaInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null); // dag|afspraak
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true; // snel wisselen tussen Mijn en Iedereen: enkel het laatste antwoord telt
    setD(null); setError(null);
    getAgenda(all).then((r) => { if (live) setD(r); }).catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [all, n]);
  return (
    <Page title="Agenda" sub="Vandaag en de komende drie weken" backTo="/">
      <div className="chips" style={{ marginBottom: 10 }}>
        <button className={`chip${!all ? ' on' : ''}`} onClick={() => setAll(false)}>Mijn agenda</button>
        <button className={`chip${all ? ' on' : ''}`} onClick={() => setAll(true)}>Iedereen</button>
      </div>
      <ErrorBox error={error} onRetry={() => setN(n + 1)} />
      {!d && !error ? <Spinner /> : null}
      {d && !d.days.length ? <Empty>Geen afspraken gepland in de komende drie weken.</Empty> : null}
      {(d ? d.days : []).map((g) => (
        <section key={g.day} style={{ marginBottom: 18 }}>
          <h3 className="agenda-day">{dayLabel(g.day, d!.today)}</h3>
          {g.items.map((a) => <Item key={a.eventId} a={a} open={open === `${g.day}|${a.eventId}`} toggle={() => setOpen(open === `${g.day}|${a.eventId}` ? null : `${g.day}|${a.eventId}`)} />)}
        </section>
      ))}
    </Page>
  );
}

function Item({ a, open, toggle }: { a: AgendaItem; open: boolean; toggle: () => void }) {
  return (
    <div className="card">
      <button type="button" className="agenda-head" aria-expanded={open} onClick={toggle}>
        <span className="card-top"><b>{a.visitType ? `${VISIT[a.visitType].icon} ` : ''}{a.customer || a.title}</b><span className="muted small">{a.start ? `${a.start}${a.end ? `–${a.end}` : ''}` : ''} {open ? '▴' : '▾'}</span></span>
        {a.customer ? <span className="muted small">{a.title}</span> : null}
        {a.technicians ? <span className="muted small">👷 {a.technicians}</span> : null}
        {a.proposal ? <span><Badge tone="orange">nog niet bevestigd door de klant</Badge></span> : null}
      </button>
      {open ? (
        <>
          {a.description ? <div className="muted small" style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>{a.description}</div> : null}
          {a.customer || a.visitType !== 'taak' ? <PlaceInfo eventId={a.eventId} /> : null}
          <Button variant="ghost" className="btn-block" style={{ marginTop: 8 }} onClick={() => navigate(eventPath(a))}>Afspraak openen</Button>
        </>
      ) : a.projectId ? <button type="button" className="linkbtn" onClick={() => navigate(`/project/${encodeURIComponent(a.projectId!)}`)}>📦 Materiaal klaarzetten</button> : null}
    </div>
  );
}
