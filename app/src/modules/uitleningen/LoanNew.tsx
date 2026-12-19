import { useEffect, useRef, useState } from 'react';
import { Button, ErrorBox, Field, Input, Page, Select } from '../../core/ui';
import { navigate } from '../../core/router';
import { useAuth } from '../../core/auth';
import { PhotoPicker } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { todayIso } from '../../core/format';
import { createLoan, listEmployees, listLocations, loanMailConfig, matchEmployee, placeOptions, searchCustomers, type Customer, type Employee } from './api';

export function LoanNew() {
  const { user } = useAuth();
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Customer[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [f, setF] = useState({ item: '', takenFrom: '', email: '', loanedOn: todayIso(), expectedBack: '', loanedById: '', note: '' });
  const [confirmMail, setConfirmMail] = useState(true);
  const [reminders, setReminders] = useState(true);
  const [emps, setEmps] = useState<Employee[]>([]);
  const [locs, setLocs] = useState<{ name: string; note?: string | null }[]>([]);
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    listEmployees().then((list) => { setEmps(list); setF((x) => ({ ...x, loanedById: x.loanedById || matchEmployee(list, user?.name) })); }).catch(() => {});
    listLocations().then(setLocs).catch(() => {});
    loanMailConfig().then((c) => setConfirmMail(c.config.confirmEnabled !== false)).catch(() => {});
  }, [user]);
  useEffect(() => {
    if (customer || q.trim().length < 2) { setResults(null); return undefined; }
    const n = ++seq.current; setSearching(true);
    const h = setTimeout(() => { searchCustomers(q.trim()).then((r) => { if (n === seq.current) setResults(r); }).catch((e) => setError((e as Error).message)).finally(() => n === seq.current && setSearching(false)); }, 350);
    return () => clearTimeout(h);
  }, [q, customer]);
  const pick = (c: Customer) => { setCustomer(c); setF((x) => ({ ...x, email: x.email || c.email || '' })); };
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    if (!customer) { setError('Kies eerst een klant.'); return; }
    if (!f.item.trim()) { setError('Wat werd uitgeleend?'); return; }
    setBusy(true); setError(null);
    try {
      const l = await createLoan({
        customer: { type: customer.type, id: customer.id, name: customer.name, phone: customer.phone || null, address: customer.address || null, email: f.email.trim() || null },
        item: f.item.trim(), takenFrom: f.takenFrom || null, loanedOn: f.loanedOn || null, expectedBack: f.expectedBack || null, loanedById: f.loanedById || null, note: f.note.trim() || null,
        remindersEnabled: reminders, sendConfirmation: confirmMail,
      });
      for (const b of photos) await enqueuePhoto('uitlening', l.id, `${l.customer_name} - ${l.item}`, b, 'bij vertrek');
      const c = l.confirmation;
      const msg = !confirmMail ? '' : c?.sent ? `mail=ok&to=${encodeURIComponent((c.to || []).join(', '))}` : c?.error ? `mail=fout&err=${encodeURIComponent(c.error)}` : !f.email.trim() ? 'mail=geen' : '';
      navigate(`/uitleningen/${l.id}?nieuw=1${msg ? `&${msg}` : ''}`, true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Page title="Nieuwe uitlening" backTo="/uitleningen">
      <div className="form">
        <Field label="Klant *">
          {customer ? (
            <div className="picked"><div><b>{customer.name}</b>{customer.type ? null : <span className="muted"> (niet in Teamleader)</span>}<div className="muted small">{[customer.address, customer.phone].filter(Boolean).join(' · ')}</div></div>
              <button type="button" className="linkbtn" onClick={() => { setCustomer(null); setQ(''); }}>wijzig</button></div>
          ) : (
            <>
              <Input type="search" placeholder="Zoek klant in Teamleader…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
              {searching ? <span className="field-hint">Zoeken…</span> : null}
              {results ? <div className="results">
                {results.map((c, i) => <button type="button" key={i} className="result" onClick={() => pick(c)}><b>{c.suggested ? 'Bedoelde je ' : ''}{c.name}</b><span className="muted small">{[c.type === 'company' ? 'bedrijf' : '', c.address].filter(Boolean).join(' · ')}</span></button>)}
                <button type="button" className="result" onClick={() => pick({ type: null, id: null, name: q.trim() })}>➕ "{q.trim()}" gebruiken (niet in Teamleader)</button>
              </div> : null}
            </>
          )}
        </Field>
        <Field label="Wat wordt uitgeleend? *"><Input value={f.item} onChange={set('item')} placeholder="bv. bouwdroger, elektrische verwarming" /></Field>
        <Field label="Genomen uit" hint="Zodat het terug op zijn plaats komt."><Select value={f.takenFrom} onChange={set('takenFrom')}><option value="">— niet opgegeven —</option>{placeOptions(locs).map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}</Select></Field>
        <div className="grid2">
          <Field label="Uitgeleend op"><Input type="date" value={f.loanedOn} onChange={set('loanedOn')} /></Field>
          <Field label="Verwacht terug"><Input type="date" value={f.expectedBack} onChange={set('expectedBack')} /></Field>
        </div>
        <Field label="Uitgeleend door"><Select value={f.loanedById} onChange={set('loanedById')}><option value="">— kies —</option>{emps.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</Select></Field>
        <Field label="E-mail klant"><Input type="email" inputMode="email" value={f.email} onChange={set('email')} placeholder="naam@voorbeeld.be" /></Field>
        <label className="check"><input type="checkbox" checked={confirmMail} onChange={(e) => setConfirmMail(e.target.checked)} /> Bevestigingsmail nu naar de klant</label>
        <label className="check"><input type="checkbox" checked={reminders} onChange={(e) => setReminders(e.target.checked)} /> Herinneringsmail als het niet tijdig terug is</label>
        <Field label="Opmerking"><Input value={f.note} onChange={set('note')} /></Field>
        <div className="field"><span className="field-label">Foto's (staat bij vertrek)</span>
          {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
          <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
        </div>
        <ErrorBox error={error} />
        <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
      </div>
    </Page>
  );
}
