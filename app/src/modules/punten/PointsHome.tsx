import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Input, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, daysSince } from '../../core/format';
import { customerPath, getOverview, type CustomerRow, type Overview } from './api';

const dayLabel = (d: string | null, today: string) => {
  if (!d) return '';
  if (d === today) return 'vandaag';
  const t = new Date(`${today}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + 1);
  return d === t.toISOString().slice(0, 10) ? 'morgen' : fmtDate(d);
};

export function PointsHome() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const load = () => { getOverview().then((r) => { setData(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, []);
  const filter = (c: CustomerRow) => !q.trim() || c.customer.toLowerCase().includes(q.trim().toLowerCase());
  const row = (c: CustomerRow) => (
    <Card key={c.customerKey} onClick={() => navigate(customerPath(c.customerKey))} tone={c.nextVisit && data && c.nextVisit.date === data.today ? 'warn' : undefined}>
      <div className="card-top"><b>{c.customer}</b><Badge tone="orange">📌 {c.open}</Badge></div>
      <div className="card-meta">
        {c.nextVisit ? <span>📅 {dayLabel(c.nextVisit.date, data ? data.today : '')}{c.nextVisit.start ? ` ${c.nextVisit.start}` : ''}{c.nextVisit.users ? ` · 👷 ${c.nextVisit.users}` : ''}</span> : <span className="muted">nog geen bezoek gepland</span>}
        {c.withMaterial ? <span>🧰 materiaal mee</span> : null}
      </div>
      {!c.nextVisit ? <div className="card-meta"><span className="muted small">open sinds {daysSince(c.oldest)} d.</span></div> : null}
    </Card>
  );
  return (
    <Page title="Openstaande punten" sub="Losse eindjes bij klanten" backTo="/">
      <ErrorBox error={error} onRetry={load} />
      {!data && !error ? <Spinner /> : null}
      {data ? (
        <>
          <div className="section-title">Vandaag en morgen</div>
          {data.soon.length ? data.soon.map(row) : <Empty>Geen bezoeken vandaag of morgen bij klanten met openstaande punten.</Empty>}
          <div className="section-title" style={{ marginTop: 14 }}>Alle klanten met openstaande punten</div>
          {data.customers.length > 6 ? <Input type="search" placeholder="Zoek klant…" value={q} onChange={(e) => setQ(e.target.value)} /> : null}
          {data.customers.length ? data.customers.filter(filter).map(row) : <Empty>Er staan geen punten open.</Empty>}
        </>
      ) : null}
      <button className="fab" onClick={() => navigate('/punten/nieuw')}>📌 Nieuw punt</button>
    </Page>
  );
}
