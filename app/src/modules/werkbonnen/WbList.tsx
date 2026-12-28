import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, todayIso } from '../../core/format';
import { useAuth } from '../../core/auth';
import { myAppointments, recentWorkOrders, VISIT, type Appointment, type WorkOrder } from './api';

export function WbList() {
  const { user } = useAuth();
  const manager = !!user && (user.role === 'admin' || user.role === 'supervisor');
  const [all, setAll] = useState(false);
  const [items, setItems] = useState<Appointment[] | null>(null);
  const [recent, setRecent] = useState<WorkOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setItems(null);
    myAppointments(all).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message));
    recentWorkOrders().then(setRecent).catch(() => setRecent([]));
  };
  useEffect(load, [all]);
  const today = todayIso();
  const open = (a: Appointment) => navigate(a.interventionId ? `/interventies/${a.interventionId}`
    : a.visitType && a.visitType !== 'werk' ? `/verslagen/afspraak/${encodeURIComponent(a.eventId)}` : `/werkbonnen/afspraak/${encodeURIComponent(a.eventId)}`);
  const status = (a: Appointment) => {
    if (a.workOrderId) return <Badge tone="green">📝 werkbon</Badge>;
    if (a.visitReportId) return <Badge tone="green">🗣 verslag</Badge>;
    if (a.interventionId) return <Badge tone="orange">interventie</Badge>;
    if (a.reportMissing) return <Badge tone="red">⚠ {a.visitType === 'werk' ? 'werkbon' : 'verslag'} ontbreekt</Badge>;
    if (a.visitType === 'taak') return a.done ? <Badge tone="green">✓ klaar</Badge> : <Badge tone="grey">taak</Badge>;
    return <Badge tone={a.date === today ? 'blue' : a.date < today ? 'orange' : 'grey'}>{a.date === today ? 'vandaag' : fmtDate(a.date)}</Badge>;
  };
  return (
    <Page title="Werkbonnen & verslagen" sub="Bezoek = verslag · werk = werkbon + LMRA · taak = klaar zetten" backTo="/">
      <div className="chips" style={{ marginBottom: 10 }}>
        <button className={`chip${!all ? ' on' : ''}`} onClick={() => setAll(false)}>Mijn afspraken</button>
        <button className={`chip${all ? ' on' : ''}`} onClick={() => setAll(true)}>{manager ? 'Iedereen' : 'Alle afspraken'}</button>
      </div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>{all ? 'Geen afspraken van eergisteren tot morgen.' : 'Je staat van eergisteren tot morgen niet ingepland.'}</Empty> : null}
      {(items || []).map((a) => (
        <Card key={a.eventId} onClick={() => open(a)} tone={a.reportMissing ? 'late' : undefined}>
          <div className="card-top"><b>{a.visitType ? `${VISIT[a.visitType].icon} ` : ''}{a.customer || a.title}</b>{status(a)}</div>
          {a.customer ? <div>{a.title}</div> : null}
          {a.visitType === 'werk' && !a.lmraId && !a.workOrderId && a.date === today ? <div className="muted small">🦺 nog geen risicoanalyse</div> : null}
          <div className="card-meta">
            <span className="muted small">{a.date === today ? 'vandaag' : fmtDate(a.date)}{a.start ? ` ${a.start}${a.end ? `–${a.end}` : ''}` : ''}</span>
            <span className="muted small">{a.technicians || ''}</span>
          </div>
        </Card>
      ))}
      {recent && recent.length ? (
        <section className="section" style={{ marginTop: 18 }}>
          <h3 className="section-title">Laatste werkbonnen</h3>
          {recent.slice(0, 10).map((w) => (
            <Card key={w.id} onClick={() => navigate(w.source === 'interventie' && w.interventionId ? `/interventies/${w.interventionId}` : `/werkbonnen/afspraak/${encodeURIComponent(w.eventId || '')}`)}>
              <div className="card-top"><b>{w.customer || '—'}</b><span className="muted small">{w.ref}</span></div>
              <div className="muted small" style={{ whiteSpace: 'pre-wrap' }}>{w.text.slice(0, 120)}{w.text.length > 120 ? '…' : ''}</div>
              <div className="card-meta"><span className="muted small">{fmtDate(w.date)} · {w.source === 'interventie' ? 'interventie' : 'Planning'}</span><span className="muted small">{w.technicians || w.createdBy || ''}</span></div>
            </Card>
          ))}
        </section>
      ) : null}
    </Page>
  );
}
