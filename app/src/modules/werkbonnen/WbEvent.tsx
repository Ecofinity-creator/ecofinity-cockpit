import { useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Spinner, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, fmtDateTime } from '../../core/format';
import { EventPhotos, PhotoSection } from '../../core/PhotoSection';
import { SignaturePad } from '../../core/SignaturePad';
import { openPdf } from '../../core/pdf';
import { emptyNext, NextTimeFields, type NextTimeValue } from './NextTime';
import { PlaceInfo } from './PlaceInfo';
import { getForEvent, pdfPath, saveForEvent, VISIT, type EventInfo, type WorkOrder } from './api';

type Mat = { desc: string; qty: string };

export function WbEvent({ eventId }: { eventId: string }) {
  const [ev, setEv] = useState<EventInfo | null>(null);
  const [wo, setWo] = useState<WorkOrder | null>(null);
  const [photoSetId, setPhotoSetId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [hours, setHours] = useState('');
  const [travel, setTravel] = useState(true);
  const [mats, setMats] = useState<Mat[]>([]);
  const [followUp, setFollowUp] = useState(false);
  const [next, setNext] = useState<NextTimeValue>(emptyNext);
  const [nextErr, setNextErr] = useState<string | null>(null);
  const [sigName, setSigName] = useState('');
  const [sig, setSig] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const fill = (w: WorkOrder | null) => {
    setText(w ? w.text : ''); setHours(w ? String(w.hours).replace('.', ',') : ''); setTravel(w ? w.travel : true);
    setMats(w ? w.materials.map((m) => ({ desc: m.desc, qty: String(m.qty).replace('.', ',') })) : []);
    setNext(w && w.nextTime && w.nextTime.status === 'open' ? { text: w.nextTime.text, material: w.nextTime.material } : emptyNext);
    setFollowUp(w ? w.followUp : false); setSigName(w && w.signatureName ? w.signatureName : ''); setSig(null);
  };
  const load = () => {
    getForEvent(eventId).then((r) => {
      setEv(r.event); setWo(r.workOrder); setPhotoSetId(r.photoSetId || null); setError(null); fill(r.workOrder); setEditing(!r.workOrder);
      if (r.event.interventionId) navigate(`/interventies/${r.event.interventionId}`, true);
    }).catch((e) => setError((e as Error).message));
  };
  useEffect(load, [eventId]);

  const save = async () => {
    if (!text.trim()) { setSaveErr('Beschrijf wat er gedaan is.'); return; }
    if (!sig && !(wo && wo.hasSignature) && !followUp && !confirm('Zonder handtekening van de klant bewaren?')) return;
    setBusy(true); setSaveErr(null);
    try {
      const res = await saveForEvent(eventId, {
        text, hours: hours.replace(',', '.') || 0, travel, followUp, signatureName: sigName || null, signaturePng: sig, nextTime: next,
        materials: mats.filter((m) => m.desc.trim()).map((m) => ({ desc: m.desc.trim(), qty: Number(m.qty.replace(',', '.')) || 1 })),
      });
      setNextErr(res.nextError || null);
      const r = await getForEvent(eventId);
      setWo(r.workOrder); fill(r.workOrder); setEditing(false); setSaved(true);
    } catch (e) { setSaveErr((e as Error).message); }
    setBusy(false);
  };
  const pdf = async () => { if (!wo) return; try { await openPdf(pdfPath(wo.id)); } catch (e) { setSaveErr((e as Error).message); } };

  if (error) return <Page title="Werkbon" backTo="/werkbonnen"><ErrorBox error={error} onRetry={load} /></Page>;
  if (!ev) return <Page title="Werkbon" backTo="/werkbonnen"><Spinner /></Page>;

  return (
    <Page title={ev.customer || ev.title} sub={wo ? wo.ref : 'Nieuwe werkbon'} backTo="/werkbonnen">
      <section className="section">
        <Row k="Afspraak">{ev.title}</Row>
        <Row k="Wanneer">{fmtDate(ev.date)}{ev.start ? ` ${ev.start}${ev.end ? `–${ev.end}` : ''}` : ''}</Row>
        {ev.projectTitle ? <Row k="Project">{ev.projectTitle}</Row> : null}
        {ev.technicians ? <Row k="Ingepland">{ev.technicians}</Row> : null}
        {ev.description ? <div className="muted small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{ev.description}</div> : null}
        <PlaceInfo eventId={eventId} />
      </section>

      {ev.visitType && ev.visitType !== 'werk' ? (
        <Notice tone="warn">Deze afspraak staat als <b>{VISIT[ev.visitType].label}</b>. Bewaar je hier een werkbon, dan wordt ze <b>Werk</b>.{' '}
          {ev.visitType === 'bezoek' ? <button className="linkbtn" onClick={() => navigate(`/verslagen/afspraak/${encodeURIComponent(eventId)}`, true)}>Liever een bezoeksverslag</button> : null}</Notice>
      ) : null}
      {!ev.interventionId && !ev.lmraId ? (
        <Notice tone="warn">🦺 Nog geen risicoanalyse (LMRA) voor deze werf{ev.date ? ` op ${fmtDate(ev.date)}` : ''}.{' '}
          <button className="linkbtn" onClick={() => navigate(`/werf/nieuw?afspraak=${encodeURIComponent(eventId)}`)}>Nu invullen</button></Notice>
      ) : ev.lmraId ? <div className="muted small" style={{ margin: '4px 0 8px' }}>🦺 Risicoanalyse ingevuld ✓</div> : null}

      {saved ? <Notice>✓ Werkbon bewaard.</Notice> : null}
      {nextErr ? <Notice tone="warn">“Volgende keer niet vergeten” is niet bewaard: {nextErr}</Notice> : null}

      {wo && !editing ? (
        <section className="section">
          <h3 className="section-title">Werkbon {wo.ref}</h3>
          <div style={{ whiteSpace: 'pre-wrap' }}>{wo.text}</div>
          <div className="muted small" style={{ marginTop: 6 }}>{String(wo.hours).replace('.', ',')} uur{wo.travel ? ' · verplaatsing' : ''}{wo.followUp ? ' · vervolgbezoek nodig' : ''}</div>
          {wo.materials.length ? <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>{wo.materials.map((m, i) => <li key={i}>{String(m.qty).replace('.', ',')} × {m.desc}</li>)}</ul> : null}
          {wo.nextTime && wo.nextTime.status !== 'geschrapt' ? (
            <div style={{ marginTop: 8 }}>
              <b>📌 Volgende keer niet vergeten</b>{wo.nextTime.status === 'opgelost' ? <> <Badge tone="green">✓ opgelost</Badge></> : null}
              <div style={{ whiteSpace: 'pre-wrap' }}>{wo.nextTime.text}</div>
              {wo.nextTime.material ? <div>🧰 {wo.nextTime.material}</div> : null}
              <button className="linkbtn" onClick={() => navigate(`/punten/klant/${encodeURIComponent(wo.nextTime!.customerKey)}`)}>Open punten van deze klant</button>
            </div>
          ) : null}
          <div style={{ marginTop: 6 }}>{wo.hasSignature ? <Badge tone="green">✍ getekend{wo.signatureName ? ` door ${wo.signatureName}` : ''}</Badge> : <Badge tone="orange">niet getekend</Badge>}</div>
          <div className="muted small" style={{ marginTop: 6 }}>{wo.createdBy} · {fmtDateTime(wo.createdAt)}{wo.updatedBy && wo.updatedAt !== wo.createdAt ? ` · aangepast door ${wo.updatedBy}` : ''}</div>
          <ErrorBox error={saveErr} />
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <Button variant="light" onClick={() => { setSaved(false); setEditing(true); }}>Aanpassen</Button>
            <Button variant="light" onClick={() => void pdf()}>📄 PDF</Button>
          </div>
        </section>
      ) : null}

      {wo ? <PhotoSection kind="werkbon" entityId={wo.id} label={`${wo.ref} ${wo.customer || ''}`} title="Foto's (voor / na)" />
        : <EventPhotos eventId={eventId} setId={photoSetId} label={`${ev.customer || ev.title || 'Afspraak'} ${ev.date}`} info={{ title: ev.title, customer: ev.customer, date: ev.date }} title="Foto's (voor / na)" />}

      {editing ? (
        <section className="section">
          <h3 className="section-title">{wo ? 'Werkbon aanpassen' : 'Werkbon'}</h3>
          <Field label="Wat werd er gedaan?"><TextArea rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="bv. Warmtepomp geplaatst, leidingen gevuld en ontlucht, opgestart en uitleg gegeven" /></Field>
          <div style={{ display: 'flex', gap: 12 }}>
            <Field label="Uren arbeid (alle mannen samen)"><Input inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} placeholder="1,5" /></Field>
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
          <label className="check"><input type="checkbox" checked={followUp} onChange={(e) => setFollowUp(e.target.checked)} /> Nog niet afgewerkt: vervolgbezoek nodig</label>
          <NextTimeFields value={next} onChange={setNext} />
          <Field label="Naam klant (handtekening)"><Input value={sigName} onChange={(e) => setSigName(e.target.value)} placeholder={ev.customer || ''} /></Field>
          {wo && wo.hasSignature ? <div className="muted small" style={{ marginBottom: 6 }}>De klant tekende al. Teken opnieuw om de handtekening te vervangen.</div> : null}
          <SignaturePad value={sig} onChange={setSig} />
          <ErrorBox error={saveErr} />
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            {wo ? <Button variant="ghost" onClick={() => { fill(wo); setEditing(false); setSaveErr(null); }}>Annuleren</Button> : null}
            <Button onClick={() => void save()} busy={busy}>✓ Werkbon bewaren</Button>
          </div>
          {!wo ? <div className="muted small" style={{ marginTop: 6 }}>Na het bewaren kan je foto's toevoegen en de pdf openen.</div> : null}
        </section>
      ) : null}
    </Page>
  );
}
