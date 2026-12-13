import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, daysSince, todayIso, isoDay } from '../../core/format';
import { useAuth } from '../../core/auth';
import { allInterventions, myInterventions, type Intervention } from './api';

const order = (a: Intervention, b: Intervention) => {
  const da = isoDay(a.planned_date) || '9999'; const db = isoDay(b.planned_date) || '9999';
  if (da !== db) return da < db ? -1 : 1;
  if (a.urgency !== b.urgency) return a.urgency === 'dringend' ? -1 : 1;
  return a.created_at < b.created_at ? -1 : 1;
};

export function IvList() {
  const { user } = useAuth();
  const manager = !!user && (user.role === 'admin' || user.role === 'supervisor');
  const [all, setAll] = useState(manager);
  const [items, setItems] = useState<Intervention[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { (all ? allInterventions() : myInterventions()).then((r) => { setItems(r.filter((i) => ['open', 'ingepland'].includes(i.status)).sort(order)); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, [all]);
  const today = todayIso();
  return (
    <Page title="Interventies" sub="Dringende tussenkomsten · werkbon invullen" backTo="/">
      {manager ? (
        <div className="chips" style={{ marginBottom: 10 }}>
          <button className={`chip${all ? ' on' : ''}`} onClick={() => { setItems(null); setAll(true); }}>Alle</button>
          <button className={`chip${!all ? ' on' : ''}`} onClick={() => { setItems(null); setAll(false); }}>Enkel mijn soort werk</button>
        </div>
      ) : null}
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>Geen open interventies. 👍</Empty> : null}
      {(items || []).map((i) => {
        const d = isoDay(i.planned_date);
        return (
          <Card key={i.id} onClick={() => navigate(`/interventies/${i.id}`)} tone={i.urgency === 'dringend' && !d ? 'warn' : undefined}>
            <div className="card-top"><b>{i.customer_name}</b>
              {d ? <Badge tone={d === today ? 'green' : 'blue'}>📅 {d === today ? 'vandaag' : fmtDate(d)}{i.planned_start ? ` ${i.planned_start}` : ''}</Badge>
                : i.urgency === 'dringend' ? <Badge tone="red">Dringend</Badge> : <Badge>Nog in te plannen</Badge>}
            </div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{i.description}</div>
            <div className="card-meta">
              <span className="muted small">{[i.device_brand, i.device_model].filter(Boolean).join(' ')}{i.workorder ? ' · 📝 werkbon' : ''}</span>
              <span className="muted small">{i.assigned_names || `${daysSince(i.created_at)} d. geleden`}</span>
            </div>
          </Card>
        );
      })}
    </Page>
  );
}
