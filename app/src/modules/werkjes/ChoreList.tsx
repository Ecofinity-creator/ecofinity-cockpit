import { useEffect, useState } from 'react';
import { Badge, Button, Card, Empty, ErrorBox, Field, Page, Sheet, Spinner, TextArea, useToast } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, daysSince } from '../../core/format';
import { customerPath } from '../punten/api';
import { useAuth } from '../../core/auth';
import { allChores, finishChore, myChores, type Chore } from './api';

export function ChoreList() {
  const [items, setItems] = useState<Chore[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Chore | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [toast, showToast] = useToast();
  const { user } = useAuth();
  const manager = !!user && (user.role === 'admin' || user.role === 'supervisor');
  // supervisor/beheerder: standaard alle werkjes, met de keuze om enkel de eigen te zien
  const [all, setAll] = useState(manager);
  const load = () => { (all ? allChores() : myChores()).then((r) => { setItems(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, [all]);
  const finish = async () => {
    if (!open) return;
    setBusy(true); setSheetErr(null);
    try { await finishChore(open, note); showToast('Werkje afgewerkt ✓'); setOpen(null); load(); } catch (e) { setSheetErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <Page title="Losse werkjes" sub={all ? 'Alle openstaande werkjes' : 'Als er eens wat tijd is'} backTo="/">
      {toast}
      {manager ? (
        <div className="chips" style={{ marginBottom: 10 }}>
          <button className={`chip${all ? ' on' : ''}`} onClick={() => { setItems(null); setAll(true); }}>Alle werkjes</button>
          <button className={`chip${!all ? ' on' : ''}`} onClick={() => { setItems(null); setAll(false); }}>Enkel mijn soort werk</button>
        </div>
      ) : null}
      <ErrorBox error={error} onRetry={load} />
      {!items && !error ? <Spinner /> : null}
      {items && !items.length ? <Empty>{all ? 'Er staan geen losse werkjes open. 👍' : 'Geen losse werkjes voor jou. 👍'}</Empty> : null}
      {(items || []).map((c) => (
        <Card key={c.id} onClick={() => { setOpen(c); setNote(''); setSheetErr(null); }} tone={c.urgency === 'dringend' ? 'warn' : undefined}>
          <div className="card-top"><b>{c.customer_name}</b>{c.urgency === 'dringend' ? <Badge tone="red">Dringend</Badge> : c.status === 'ingepland' ? <Badge tone="blue">📅 {fmtDate(c.planned_date)}</Badge> : null}</div>
          <div style={{ whiteSpace: 'pre-wrap' }}>{c.description}</div>
          <div className="card-meta">
            <span>{c.work_type_name ? <Badge tone="green">{c.work_type_name}</Badge> : null}{c.open_points_key ? ' 📌 open punten' : ''}</span>
            <span className="muted small">{daysSince(c.created_at)} d. geleden{all && c.created_by ? ` · ${c.created_by}` : ''}</span>
          </div>
        </Card>
      ))}
      {open ? (
        <Sheet title={open.customer_name} onClose={() => setOpen(null)}>
          <div style={{ whiteSpace: 'pre-wrap', marginBottom: 8 }}>{open.description}</div>
          {open.note ? <div className="muted small" style={{ whiteSpace: 'pre-wrap', marginBottom: 8 }}>{open.note}</div> : null}
          {open.customer_phone ? <div>📞 <a href={`tel:${open.customer_phone.replace(/\s+/g, '')}`}>{open.customer_phone}</a></div> : null}
          {open.customer_address ? <div>📍 <a href={`https://maps.google.com/?q=${encodeURIComponent(open.customer_address)}`} target="_blank" rel="noreferrer">{open.customer_address}</a></div> : null}
          {open.open_points_key ? (
            <div style={{ marginTop: 10 }}><Button variant="light" onClick={() => navigate(customerPath(open.open_points_key as string))}>📌 Openstaande punten afvinken</Button>
              <div className="muted small" style={{ marginTop: 4 }}>Dit werkje sluit vanzelf zodra alle punten afgevinkt zijn.</div></div>
          ) : (
            <>
              <Field label="Notitie (optioneel)"><TextArea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Wat werd er gedaan?" /></Field>
              <ErrorBox error={sheetErr} />
              <Button onClick={() => void finish()} busy={busy}>✓ Afgewerkt</Button>
            </>
          )}
        </Sheet>
      ) : null}
    </Page>
  );
}
