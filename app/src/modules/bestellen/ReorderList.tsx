import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Input, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate } from '../../core/format';
import { listRequests, STATUS_LABEL, STATUS_TONE, type ReorderRequest } from './api';

export function ReorderList() {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [items, setItems] = useState<ReorderRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { listRequests(all, q.trim()).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(() => { const h = setTimeout(load, q ? 300 : 0); return () => clearTimeout(h); }, [q, all]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Page title="Bestellen" sub="Verbruiksmateriaal" backTo="/">
      <div className="searchbar">
        <Input type="search" placeholder="Zoek materiaal of leverancier" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="chips">
          <button className={`chip ${!all ? 'on' : ''}`} onClick={() => setAll(false)}>Open</button>
          <button className={`chip ${all ? 'on' : ''}`} onClick={() => setAll(true)}>Alles</button>
        </div>
      </div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>{q ? 'Niets gevonden.' : 'Er staat niets op de bestellijst. 👍'}</Empty> : null}
      {(items || []).map((r) => (
        <Card key={r.id} onClick={() => navigate(`/bestellen/${r.id}`)}>
          <div className="card-top"><b>{r.description}</b><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></div>
          <div className="card-meta">
            {r.quantity ? <span>{r.quantity}</span> : null}
            <span>{r.supplier_name ? `🏪 ${r.supplier_name}` : '⚠ leverancier nog in te vullen'}</span>
            <span>{fmtDate(r.requested_at)}{r.requested_by ? ` · ${r.requested_by}` : ''}</span>
            {r.photo_count ? <span>📷 {r.photo_count}</span> : null}
          </div>
        </Card>
      ))}
      <button className="fab" onClick={() => navigate('/bestellen/nieuw')}>+ Laatste genomen</button>
    </Page>
  );
}
