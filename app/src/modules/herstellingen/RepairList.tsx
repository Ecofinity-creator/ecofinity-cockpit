import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Input, Page, Spinner } from '../../core/ui';
import { Link, navigate } from '../../core/router';
import { daysSince, fmtDate } from '../../core/format';
import { listLocations, listRepairs, locationLabel, STATUS_LABEL, STATUS_TONE, type Location, type Repair } from './api';

export function RepairList() {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [items, setItems] = useState<Repair[] | null>(null);
  const [locs, setLocs] = useState<Location[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = () => { listRepairs(q.trim(), all).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(() => { const h = setTimeout(load, q ? 300 : 0); return () => clearTimeout(h); }, [q, all]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { listLocations().then(setLocs).catch(() => {}); }, []);
  return (
    <Page title="Herstellingen" backTo="/" actions={<Link to="/scan" className="iconbtn" >⌗</Link>}>
      <div className="searchbar">
        <Input type="search" placeholder="Zoek: ref, merk, serienr, locatie…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="chips">
          <button className={`chip ${!all ? 'on' : ''}`} onClick={() => setAll(false)}>Open</button>
          <button className={`chip ${all ? 'on' : ''}`} onClick={() => setAll(true)}>Alles</button>
        </div>
      </div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>{q ? 'Niets gevonden.' : 'Geen openstaande herstellingen.'}</Empty> : null}
      {(items || []).map((r) => {
        const d = daysSince(r.sent_at);
        return (
          <Card key={r.id} onClick={() => navigate(`/herstellingen/${r.id}`)}>
            <div className="card-top"><b>{r.ref}</b><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></div>
            <div className="card-title">{r.brand} {r.model || ''}</div>
            <div className="card-text clamp2">{r.defect}</div>
            <div className="card-meta">
              {r.location ? <span>📍 {locationLabel(locs, r.location)}</span> : null}
              {r.status === 'bij_hersteller' ? <span>{r.repairer_name} · {d} d.</span> : <span>{fmtDate(r.created_at)}</span>}
            </div>
          </Card>
        );
      })}
      <button className="fab" onClick={() => navigate('/herstellingen/nieuw')}>+ Nieuwe herstelling</button>
    </Page>
  );
}
