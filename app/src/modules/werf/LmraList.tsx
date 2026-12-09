import { useEffect, useState } from 'react';
import { Badge, Card, Empty, ErrorBox, Notice, Page, Spinner } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDateTime } from '../../core/format';
import { processOutbox, removeOutbox, subscribeOutbox, type OutboxItem } from '../../core/outbox';
import { RESULT, listAssessments, type Assessment, type Result } from './api';

export function LmraList() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const ok = params.get('ok') as Result | null; const waiting = params.get('wacht'); const klant = params.get('klant');
  const [items, setItems] = useState<Assessment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const load = () => { listAssessments().then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, []);
  useEffect(() => subscribeOutbox((it) => { setOutbox(it.filter((x) => x.path === '/api/werk/lmra')); }), []);
  return (
    <Page title="Werf" backTo="/">
      {ok && RESULT[ok] ? <Notice tone={ok === 'stop' ? 'warn' : 'ok'}>{RESULT[ok].icon} Risicoanalyse {klant} verstuurd: <b>{RESULT[ok].label}</b>. PDF en Teamleader-notitie volgen vanzelf.
        <br /><button className="linkbtn" onClick={() => navigate('/punten')}>📌 Openstaande punten afvinken of noteren</button></Notice> : null}
      {waiting ? <Notice tone="warn">Geen verbinding: de risicoanalyse van {klant} staat op je gsm en wordt verstuurd zodra er bereik is.</Notice> : null}
      {outbox.map((o) => (
        <Card key={o.id} tone="warn">
          <div className="card-top"><b>{o.label}</b><Badge tone="orange">wacht op verbinding</Badge></div>
          {o.error ? <div className="field-hint err">{o.error} <button className="linkbtn" onClick={() => void removeOutbox(o.id)}>verwijderen</button></div> : <button className="linkbtn" onClick={() => void processOutbox().then(load)}>nu opnieuw proberen</button>}
        </Card>
      ))}
      <div className="section-title">Risicoanalyses van vandaag</div>
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>Vandaag nog geen risicoanalyses.</Empty> : null}
      {(items || []).map((a) => (
        <Card key={a.id} tone={a.result === 'stop' ? 'late' : undefined}>
          <div className="card-top"><b>{a.customer}</b><Badge tone={RESULT[a.result].tone}>{RESULT[a.result].icon} {RESULT[a.result].label}</Badge></div>
          <div className="card-meta"><span>{fmtDateTime(a.performed_at)}</span><span>{a.team.map((t) => t.name).join(', ')}</span></div>
          <div className="card-meta"><span>{a.project_title}</span>{a.pdf_url ? <a href={a.pdf_url} target="_blank" rel="noreferrer">PDF</a> : <span className="muted">{a.pdf_error ? 'PDF mislukt' : 'PDF volgt'}</span>}</div>
        </Card>
      ))}
      <button className="fab" onClick={() => navigate('/werf/nieuw')}>🦺 Nieuwe risicoanalyse</button>
    </Page>
  );
}
