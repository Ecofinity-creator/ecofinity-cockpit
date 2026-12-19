import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../core/auth';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Select, Sheet, Spinner, useToast } from '../../core/ui';
import { PhotoPicker, PhotoSection } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { daysSince, fmtDate, isoDay, todayIso } from '../../core/format';
import { getLoan, listEmployees, listLocations, loanState, matchEmployee, placeOptions, updateLoan, type Employee, type Loan } from './api';

export function LoanDetail({ id }: { id: number }) {
  const [l, setL] = useState<Loan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'return' | 'edit' | null>(null);
  const [toast, showToast] = useToast();
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const load = useCallback(() => { getLoan(id).then((x) => { setL(x); setError(null); }).catch((e) => setError((e as Error).message)); }, [id]);
  useEffect(load, [load]);
  if (!l) return <Page title="Uitlening" backTo="/uitleningen">{error ? <ErrorBox error={error} onRetry={load} /> : <Spinner />}</Page>;
  const st = loanState(l);
  return (
    <Page title={l.item} sub={l.customer_name} backTo="/uitleningen">
      {toast}
      {params.get('nieuw') ? <Notice tone={params.get('mail') === 'fout' || params.get('mail') === 'geen' ? 'warn' : 'ok'}>
        ✓ Uitlening bewaard.{params.get('mail') === 'ok' ? ` Bevestigingsmail verstuurd naar ${params.get('to')}.` : params.get('mail') === 'fout' ? ` Bevestigingsmail mislukt: ${params.get('err')}` : params.get('mail') === 'geen' ? ' Geen e-mailadres, dus geen bevestigingsmail.' : ''}
      </Notice> : null}
      <div className="detail-head">
        {st === 'back' ? <Badge tone="green">Teruggebracht</Badge> : st === 'late' ? <Badge tone="red">{daysSince(l.expected_back)} d. te laat</Badge> : st === 'soon' ? <Badge tone="orange">Binnenkort terug</Badge> : <Badge tone="blue">Uitgeleend</Badge>}
      </div>
      <section className="section">
        <Row k="Klant">{l.customer_name}</Row>
        {l.customer_phone ? <Row k="Telefoon"><a href={`tel:${l.customer_phone.replace(/[^\d+]/g, '')}`}>{l.customer_phone}</a></Row> : null}
        {l.customer_address ? <Row k="Adres"><a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.customer_address)}`} target="_blank" rel="noopener">{l.customer_address}</a></Row> : null}
        <Row k="E-mail">{l.customer_email || <span className="muted">— (geen mails)</span>}</Row>
        {l.taken_from ? <Row k="Genomen uit">📍 {l.taken_from}</Row> : null}
        <Row k="Uitgeleend">{fmtDate(l.loaned_on)}{l.loaned_by_name ? ` · ${l.loaned_by_name}` : ''}</Row>
        <Row k="Verwacht terug">{l.expected_back ? fmtDate(l.expected_back) : '—'}</Row>
        {l.returned_on ? <Row k="Terug">{fmtDate(l.returned_on)}{l.received_by_name ? ` · ${l.received_by_name}` : ''}</Row> : null}
        {l.reminder_count ? <Row k="Herinneringen">{l.reminder_count}× verstuurd</Row> : null}
        {l.note ? <Row k="Opmerking">{l.note}</Row> : null}
      </section>
      <PhotoSection kind="uitlening" entityId={l.id} label={`${l.customer_name} - ${l.item}`} />
      {!l.returned_on ? <div className="actions">
        <Button onClick={() => setSheet('return')}>✓ Teruggebracht</Button>
        <Button variant="ghost" onClick={() => setSheet('edit')}>Wijzigen</Button>
      </div> : null}
      {sheet === 'return' ? <ReturnSheet l={l} onClose={() => setSheet(null)} onDone={(x) => { setL(x); setSheet(null); showToast('✓ Terugname geregistreerd'); }} /> : null}
      {sheet === 'edit' ? <EditSheet l={l} onClose={() => setSheet(null)} onDone={(x) => { setL(x); setSheet(null); showToast('✓ Opgeslagen'); }} /> : null}
    </Page>
  );
}

function ReturnSheet({ l, onClose, onDone }: { l: Loan; onClose: () => void; onDone: (l: Loan) => void }) {
  const { user } = useAuth();
  const [date, setDate] = useState(todayIso());
  const [emps, setEmps] = useState<Employee[]>([]);
  const [who, setWho] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  useEffect(() => { listEmployees().then((list) => { setEmps(list); setWho((w) => w || matchEmployee(list, user?.name)); }).catch(() => {}); }, [user]);
  const save = async () => {
    if (!who) { setError('Kies wie het aangenomen heeft.'); return; }
    setBusy(true); setError(null);
    try {
      const x = await updateLoan(l.id, { returnedOn: date, receivedById: who });
      for (const b of photos) await enqueuePhoto('uitlening', l.id, `${l.customer_name} - ${l.item}`, b, 'bij terugname');
      onDone(x);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet title="Teruggebracht" onClose={onClose}>
      {l.taken_from ? <Notice tone="warn">📍 Terugleggen in: <b>{l.taken_from}</b></Notice> : null}
      <Field label="Teruggebracht op"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <Field label="Aangenomen door"><Select value={who} onChange={(e) => setWho(e.target.value)}><option value="">— kies —</option>{emps.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</Select></Field>
      <div className="field"><span className="field-label">Foto van de staat (optioneel)</span>
        {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
        <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
      </div>
      <ErrorBox error={error} />
      <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
    </Sheet>
  );
}

function EditSheet({ l, onClose, onDone }: { l: Loan; onClose: () => void; onDone: (l: Loan) => void }) {
  const [expected, setExpected] = useState(isoDay(l.expected_back) || '');
  const [email, setEmail] = useState(l.customer_email || '');
  const [from, setFrom] = useState(l.taken_from || '');
  const [locs, setLocs] = useState<{ name: string; note?: string | null }[]>([]);
  useEffect(() => { listLocations().then(setLocs).catch(() => {}); }, []);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      onDone(await updateLoan(l.id, {
        expectedBack: expected || null, takenFrom: from || null,
        customer: { type: l.customer_type, id: l.customer_id, name: l.customer_name, phone: l.customer_phone, address: l.customer_address, email: email.trim() || null },
      }));
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet title="Wijzigen" onClose={onClose}>
      <Field label="Verwacht terug" hint="Een nieuwe datum = herinneringen tellen opnieuw vanaf die datum."><Input type="date" value={expected} onChange={(e) => setExpected(e.target.value)} /></Field>
      <Field label="E-mail klant"><Input type="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label="Genomen uit"><Select value={from} onChange={(e) => setFrom(e.target.value)}><option value="">— niet opgegeven —</option>{placeOptions(locs, from).map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}</Select></Field>
      <ErrorBox error={error} />
      <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
    </Sheet>
  );
}
