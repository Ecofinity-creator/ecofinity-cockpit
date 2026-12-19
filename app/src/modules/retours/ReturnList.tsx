import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Input, Page, Spinner } from '../../core/ui';
import { Link, navigate } from '../../core/router';
import { daysSince, fmtDate } from '../../core/format';
import { listReturns, qty, STATUS_LABEL, STATUS_TONE, type SupplierReturn } from './api';

function statusLine(r: SupplierReturn): string {
  if (r.status === 'aangemeld') return r.pickup_planned_on ? `ophaling ${fmtDate(r.pickup_planned_on)}${r.carrier ? ` · ${r.carrier}` : ''}` : 'wacht op ophaling';
  if (r.status === 'opgehaald') return `opgehaald ${fmtDate(r.picked_up_at)} · ${daysSince(r.picked_up_at)} d.`;
  if (r.status === 'afgehandeld') return r.outcome === 'vervanging' ? `vervangtoestel ${fmtDate(r.replacement_delivered_on)}` : r.outcome === 'creditnota' ? `creditnota ${r.credit_note_no || ''}` : 'geweigerd';
  return fmtDate(r.created_at);
}

export function ReturnList() {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [items, setItems] = useState<SupplierReturn[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { listReturns(q.trim(), all).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(() => { const h = setTimeout(load, q ? 300 : 0); return () => clearTimeout(h); }, [q, all]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Page title="Retours" backTo="/" actions={<Link to="/scan" className="iconbtn">⌗</Link>}>
      <div className="searchbar">
        <Input type="search" placeholder="Zoek: RET-…, retournr., artikel, leverancier…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="chips">
          <button className={`chip ${!all ? 'on' : ''}`} onClick={() => setAll(false)}>Open</button>
          <button className={`chip ${all ? 'on' : ''}`} onClick={() => setAll(true)}>Alles</button>
        </div>
      </div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>{q ? 'Niets gevonden.' : 'Geen openstaande retours.'}</Empty> : null}
      {(items || []).map((r) => (
        <Card key={r.id} onClick={() => navigate(`/retours/${r.id}`)}>
          <div className="card-top"><b>{r.ref}</b><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></div>
          <div className="card-title">{qty(r.quantity)}× {r.item}</div>
          <div className="card-meta">
            <span>→ {r.supplier_name}{r.supplier_rma ? ` · ${r.supplier_rma}` : ''}</span>
            <span>{statusLine(r)}</span>
          </div>
        </Card>
      ))}
      <button className="fab" onClick={() => navigate('/retours/nieuw')}>+ Nieuwe retour</button>
    </Page>
  );
}
