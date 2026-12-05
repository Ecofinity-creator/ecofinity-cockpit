import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Input, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { daysSince, fmtDate } from '../../core/format';
import { listLoans, loanState, type Loan } from './api';

export function LoanList() {
  const [all, setAll] = useState(false);
  const [q, setQ] = useState('');
  const [items, setItems] = useState<Loan[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { setItems(null); listLoans(all).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, [all]); // eslint-disable-line react-hooks/exhaustive-deps
  const term = q.trim().toLowerCase();
  const shown = (items || []).filter((l) => !term || [l.customer_name, l.item, l.note].some((x) => x && x.toLowerCase().includes(term)));
  return (
    <Page title="Uitleningen" backTo="/">
      <div className="searchbar">
        <Input type="search" placeholder="Zoek: klant of wat" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="chips">
          <button className={`chip ${!all ? 'on' : ''}`} onClick={() => setAll(false)}>Uitgeleend</button>
          <button className={`chip ${all ? 'on' : ''}`} onClick={() => setAll(true)}>Alles</button>
        </div>
      </div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !shown.length ? <Empty>{term ? 'Niets gevonden.' : 'Niets uitgeleend.'}</Empty> : null}
      {shown.map((l) => {
        const st = loanState(l);
        return (
          <Card key={l.id} tone={st === 'late' ? 'late' : undefined} onClick={() => navigate(`/uitleningen/${l.id}`)}>
            <div className="card-top"><b>{l.item}</b>
              {st === 'back' ? <Badge tone="green">Terug</Badge> : st === 'late' ? <Badge tone="red">{daysSince(l.expected_back)} d. te laat</Badge> : st === 'soon' ? <Badge tone="orange">Binnenkort terug</Badge> : <Badge tone="blue">Uitgeleend</Badge>}
            </div>
            <div className="card-title">{l.customer_name}</div>
            <div className="card-meta"><span>sinds {fmtDate(l.loaned_on)}</span>{l.expected_back ? <span>terug {fmtDate(l.expected_back)}</span> : null}</div>
          </Card>
        );
      })}
      <button className="fab" onClick={() => navigate('/uitleningen/nieuw')}>+ Nieuwe uitlening</button>
    </Page>
  );
}
