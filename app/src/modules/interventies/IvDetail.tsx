import { useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Spinner, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, fmtDateTime, isoDay } from '../../core/format';
import { PhotoSection } from '../../core/PhotoSection';
import { SignaturePad } from '../../core/SignaturePad';
import { emptyNext, NextTimeFields, type NextTimeValue } from '../werkbonnen/NextTime';
import { BILLING_LABEL, getIntervention, saveWorkOrder, type Intervention, type SaveResult } from './api';

type Mat = { desc: string; qty: string };

export function IvDetail({ id }: { id: number }) {
  const [iv, setIv] = useState<Intervention | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [hours, setHours] = useState('');
  const [travel, setTravel] = useState(true);
  const [mats, setMats] = useState<Mat[]>([]);
  const [followUp, setFollowUp] = useState(false);
  const [next, setNext] = useState<NextTimeValue>(emptyNext);
  const [sigName, setSigName] = useState('');
  const [sig, setSig] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [done, setDone] = useState<SaveResult | null>(null);
  const load = () => { getIntervention(id).then((r) => { setIv(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, [id]);

  const save = async () => {
    if (!text.trim()) { setSaveErr('Beschrijf wat er gedaan is.'); return; }
    if (!followUp && !sig && !confirm('Zonder handtekening van de klant afwerken?')) return;
    setBusy(true); setSaveErr(null);
    try {
      const r = await saveWorkOrder(id, {
        text, hours: hours || 0, travel, followUp, signatureName: sigName || null, signaturePng: sig, nextTime: next,
        materials: mats.filter((m) => m.desc.trim()).map((m) => ({ desc: m.desc.trim(), qty: Number(m.qty.replace(',', '.')) || 1 })),
      });
      setDone(r);
    } catch (e) { setSaveErr((e as Error).message); }
    setBusy(false);
  };

  if (error) return <Page title="Interventie" backTo="/interventies"><ErrorBox error={error} onRetry={load} /></Page>;
  if (!iv) return <Page title="Interventie" backTo="/interventies"><Spinner /></Page>;
  const device = [iv.device_brand, iv.device_model].filter(Boolean).join(' ');
  const closed = !['open', 'ingepland'].includes(iv.status);

  if (done) {
    return (
      <Page title="Werkbon bewaard" backTo="/interventies">
        <Notice>{done.followUp ? '✓ Werkbon bewaard. De interventie blijft open voor een vervolgbezoek.' : '✓ Werkbon bewaard en interventie afgewerkt.'}</Notice>
        {done.nextError ? <Notice tone="warn">“Volgende keer niet vergeten” is niet bewaard: {done.nextError}</Notice> : null}
        {done.report ? <p className="muted">{done.report.sent ? `✉ Verslag gemaild naar ${(done.report.to || []).join(', ')}` : `Verslag niet gemaild: ${done.report.error || done.report.skipped || ''}`}</p> : null}
        {done.invoice ? <p className="muted">{done.invoice.created ? '🧾 Conceptfactuur klaargezet voor de boekhouding.' : `Factuur: ${done.invoice.error || done.invoice.reason}`}</p> : null}
        <Button onClick={() => navigate('/interventies', true)}>Terug naar de lijst</Button>
      </Page>
    );
  }

  return (
    <Page title={iv.customer_name} sub={`INT-${String(iv.id).padStart(4, '0')}`} backTo="/interventies">
      <section className="section">
        {iv.urgency === 'dringend' ? <Badge tone="red">Dringend</Badge> : null} <Badge tone={iv.billing === 'betalend' ? 'orange' : iv.billing === 'garantie' ? 'green' : 'grey'}>{BILLING_LABEL[iv.billing] || iv.billing}</Badge>
        <div style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{iv.description}</div>
        {iv.customer_phone ? <Row k="Telefoon"><a href={`tel:${iv.customer_phone.replace(/\s+/g, '')}`}>{iv.customer_phone}</a></Row> : null}
        {iv.customer_address ? <Row k="Adres"><a href={`https://maps.google.com/?q=${encodeURIComponent(iv.customer_address)}`} target="_blank" rel="noreferrer">{iv.customer_address}</a></Row> : null}
        {device || iv.device_serial ? <Row k="Toestel">{device}{iv.device_serial ? ` · sn ${iv.device_serial}` : ''}</Row> : null}
        {iv.project_title ? <Row k="Installatie">{iv.project_title}{iv.install_date ? ` · geplaatst ${fmtDate(isoDay(iv.install_date))}` : ''}</Row> : null}
        {iv.warranty ? <Row k="Garantie">{iv.warranty.inWarranty ? `ja, tot ${fmtDate(iv.warranty.until)}` : `verlopen (${fmtDate(iv.warranty.until)})`}</Row> : null}
        {iv.planned_date ? <Row k="Ingepland">{fmtDate(isoDay(iv.planned_date))}{iv.planned_start ? ` ${iv.planned_start}` : ''}{iv.assigned_names ? ` · ${iv.assigned_names}` : ''}</Row> : null}
        {iv.note ? <div className="muted small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{iv.note}</div> : null}
      </section>

      <PhotoSection kind="interventie" entityId={iv.id} label={`INT-${String(iv.id).padStart(4, '0')} ${iv.customer_name}`} title="Foto's (voor / na)" />

      {iv.workorder ? (
        <section className="section">
          <h3 className="section-title">Vorige werkbon</h3>
          <div className="muted small">{iv.workorder.by} · {fmtDateTime(iv.workorder.at)}{iv.workorder.followUp ? ' · vervolgbezoek nodig' : ''}</div>
          <div style={{ whiteSpace: 'pre-wrap' }}>{iv.workorder.text}</div>
        </section>
      ) : null}

      {closed ? <Notice tone="warn">Deze interventie is {iv.status}.</Notice> : (
        <section className="section">
          <h3 className="section-title">Werkbon</h3>
          <Field label="Wat werd er gedaan?"><TextArea rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="bv. Druk bijgevuld, expansievat vervangen, foutcode gewist en getest" /></Field>
          <div style={{ display: 'flex', gap: 12 }}>
            <Field label="Uren (arbeid)"><Input inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} placeholder="1,5" /></Field>
            <label className="check" style={{ alignSelf: 'center' }}><input type="checkbox" checked={travel} onChange={(e) => setTravel(e.target.checked)} /> verplaatsing</label>
          </div>
          <Field label="Gebruikt materiaal">
            <div>
              {mats.map((m, i) => (
                <div key={i} style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                  <Input style={{ width: 64 }} inputMode="decimal" value={m.qty} onChange={(e) => setMats(mats.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} />
                  <Input value={m.desc} placeholder="omschrijving" onChange={(e) => setMats(mats.map((x, j) => (j === i ? { ...x, desc: e.target.value } : x)))} />
                  <button type="button" className="linkbtn" onClick={() => setMats(mats.filter((_, j) => j !== i))}>✕</button>
                </div>
              ))}
              <Button variant="light" type="button" onClick={() => setMats([...mats, { desc: '', qty: '1' }])}>+ materiaal</Button>
            </div>
          </Field>
          <label className="check"><input type="checkbox" checked={followUp} onChange={(e) => setFollowUp(e.target.checked)} /> Nog niet opgelost: vervolgbezoek nodig</label>
          <NextTimeFields value={next} onChange={setNext} />
          <Field label="Naam klant (handtekening)"><Input value={sigName} onChange={(e) => setSigName(e.target.value)} placeholder={iv.customer_name} /></Field>
          <SignaturePad value={sig} onChange={setSig} />
          <ErrorBox error={saveErr} />
          <div style={{ marginTop: 12 }}>
            <Button onClick={() => void save()} busy={busy}>{followUp ? 'Werkbon bewaren (blijft open)' : '✓ Werkbon bewaren en afwerken'}</Button>
          </div>
          <div className="muted small" style={{ marginTop: 6 }}>De klant krijgt een kort verslag per mail{iv.billing === 'betalend' ? ' en de boekhouding een conceptfactuur' : ''}.</div>
        </section>
      )}
    </Page>
  );
}
