import { useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Select, Spinner, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, fmtDateTime } from '../../core/format';
import { EventPhotos, PhotoSection } from '../../core/PhotoSection';
import { openPdf } from '../../core/pdf';
import { PlaceInfo } from './PlaceInfo';
import { getVisit, saveVisit, setTaskDone, setVisitType, visitPdfPath, VISIT, type Template, type TemplateField, type VisitEvent, type VisitReport, type VisitType } from './api';

/** Bezoeksverslag bij een afspraak van soort Bezoek (en de keuze van de soort zelf). */
export function VrEvent({ eventId }: { eventId: string }) {
  const [ev, setEv] = useState<VisitEvent | null>(null);
  const [rep, setRep] = useState<VisitReport | null>(null);
  const [photoSetId, setPhotoSetId] = useState<number | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [tplKey, setTplKey] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const fill = (r: VisitReport | null, suggested: string | null, tpls: Template[]) => {
    setTplKey(r ? r.templateKey : suggested || (tpls[0] ? tpls[0].key : ''));
    setValues(r ? Object.fromEntries(r.fields.map((f) => [f.id, f.value || ''])) : {});
  };
  const load = () => {
    getVisit(eventId).then((r) => {
      if (r.event.interventionId) { navigate(`/interventies/${r.event.interventionId}`, true); return; }
      if (r.event.visitType === 'werk') { navigate(`/werkbonnen/afspraak/${encodeURIComponent(eventId)}`, true); return; }
      setEv(r.event); setRep(r.report); setPhotoSetId(r.photoSetId || null); setTemplates(r.templates); fill(r.report, r.suggestedTemplate, r.templates);
      setEditing(!r.report); setError(null);
    }).catch((e) => setError((e as Error).message));
  };
  useEffect(load, [eventId]);

  const changeType = async (type: VisitType, confirmText: string) => {
    if (!confirm(confirmText)) return;
    setBusy(true); setSaveErr(null);
    try {
      await setVisitType(eventId, type);
      if (type === 'werk') { navigate(`/werkbonnen/afspraak/${encodeURIComponent(eventId)}`, true); return; }
      load();
    } catch (e) { setSaveErr((e as Error).message); }
    setBusy(false);
  };
  const toggleDone = async (done: boolean) => {
    setBusy(true); setSaveErr(null);
    try { const r = await setTaskDone(eventId, done); setEv((e) => (e ? { ...e, done: r.done, doneBy: r.doneBy } : e)); } catch (e) { setSaveErr((e as Error).message); }
    setBusy(false);
  };
  const save = async () => {
    const tpl = templates.find((t) => t.key === tplKey);
    if (!tpl) { setSaveErr('Kies een soort verslag.'); return; }
    const miss = tpl.fields.find((f) => f.required && !String(values[f.id] || '').trim());
    if (miss) { setSaveErr(`Vul in: ${miss.label}.`); document.getElementById(`vf-${miss.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    setBusy(true); setSaveErr(null);
    try {
      const r = await saveVisit(eventId, { templateKey: tplKey, values });
      const fresh = await getVisit(eventId);
      setRep(fresh.report); fill(fresh.report, null, templates); setEditing(false);
      setMsg(r.teamleader && r.teamleader.ok === false ? `✓ Verslag bewaard (Teamleader-notitie mislukt: ${r.teamleader.error}).` : '✓ Verslag bewaard.');
    } catch (e) { setSaveErr((e as Error).message); }
    setBusy(false);
  };
  const pdf = async () => { if (!rep) return; try { await openPdf(visitPdfPath(rep.id)); } catch (e) { setSaveErr((e as Error).message); } };

  if (error) return <Page title="Verslag" backTo="/werkbonnen"><ErrorBox error={error} onRetry={load} /></Page>;
  if (!ev) return <Page title="Verslag" backTo="/werkbonnen"><Spinner /></Page>;
  const type = ev.visitType || 'bezoek';
  const tpl = templates.find((t) => t.key === tplKey);

  return (
    <Page title={ev.customer || ev.title} sub={rep ? rep.ref : `${VISIT[type].icon} ${VISIT[type].label}`} backTo="/werkbonnen">
      <section className="section">
        <Row k="Afspraak">{ev.title}</Row>
        <Row k="Wanneer">{fmtDate(ev.date)}{ev.start ? ` ${ev.start}${ev.end ? `–${ev.end}` : ''}` : ''}</Row>
        {ev.technicians ? <Row k="Ingepland">{ev.technicians}</Row> : null}
        <Row k="Soort">{VISIT[type].icon} {VISIT[type].label}{ev.visitTypeSource === 'auto' && ev.visitTypeReason ? <span className="muted small"> · automatisch ({ev.visitTypeReason})</span> : null}</Row>
        {ev.description ? <div className="muted small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{ev.description}</div> : null}
        <PlaceInfo eventId={eventId} />
      </section>

      {type === 'taak' ? (
        <section className="section">
          <Notice>{ev.done ? `✓ Deze taak is klaar${ev.doneBy ? ` (${ev.doneBy})` : ''}.` : '📋 Dit is een taak: geen verslag nodig, enkel klaar zetten.'}</Notice>
          <div style={{ marginTop: 10 }}>
            {ev.done
              ? <Button variant="light" busy={busy} onClick={() => void toggleDone(false)}>Terug openzetten</Button>
              : <Button busy={busy} onClick={() => void toggleDone(true)}>✓ Taak klaar</Button>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            <Button variant="light" busy={busy} onClick={() => void changeType('bezoek', 'Was dit een bezoek bij een klant? Dan maak je een bezoeksverslag.')}>🗣 Toch een bezoek</Button>
            <Button variant="light" busy={busy} onClick={() => void changeType('werk', 'Werd er gewerkt? Dan maak je een werkbon en een risicoanalyse.')}>🔧 Toch gewerkt</Button>
          </div>
          <ErrorBox error={saveErr} />
        </section>
      ) : null}

      {msg ? <Notice>{msg}</Notice> : null}

      {type === 'bezoek' && rep && !editing ? (
        <section className="section">
          <h3 className="section-title">{rep.templateLabel}</h3>
          {rep.fields.filter((f) => f.value).map((f) => (
            f.type === 'textarea'
              ? <div key={f.id} style={{ marginBottom: 8 }}><div className="muted small">{f.label}</div><div style={{ whiteSpace: 'pre-wrap' }}>{f.value}</div></div>
              : <Row key={f.id} k={f.label}>{f.type === 'date' ? fmtDate(f.value) : f.value}</Row>
          ))}
          <div style={{ marginTop: 6 }}>
            {rep.followUpAt ? <Badge tone="green">✓ offerte-opvolging</Badge> : rep.noteAt ? <Badge tone="green">✓ in Teamleader</Badge> : rep.noteError ? <Badge tone="orange">Teamleader mislukt</Badge> : null}
          </div>
          <div className="muted small" style={{ marginTop: 6 }}>{rep.createdBy} · {fmtDateTime(rep.createdAt)}{rep.updatedBy && rep.updatedAt !== rep.createdAt ? ` · aangepast door ${rep.updatedBy}` : ''}</div>
          <ErrorBox error={saveErr} />
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <Button variant="light" onClick={() => { setMsg(null); setEditing(true); }}>Aanpassen</Button>
            <Button variant="light" onClick={() => void pdf()}>📄 PDF</Button>
          </div>
        </section>
      ) : null}

      {type === 'bezoek' && rep ? <PhotoSection kind="bezoek" entityId={rep.id} label={`${rep.ref} ${rep.customer || ''}`} title="Foto's" /> : null}
      {type === 'bezoek' && !rep ? <EventPhotos eventId={eventId} setId={photoSetId} label={`${ev.customer || ev.title || 'Bezoek'} ${ev.date}`} info={{ title: ev.title, customer: ev.customer, date: ev.date }} title="Foto's" /> : null}

      {type === 'bezoek' && editing ? (
        <section className="section">
          <h3 className="section-title">{rep ? 'Verslag aanpassen' : 'Bezoeksverslag'}</h3>
          <Field label="Soort verslag">
            <Select value={tplKey} onChange={(e) => setTplKey(e.target.value)}>
              {templates.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </Select>
          </Field>
          {tpl ? tpl.fields.map((f) => <VisitField key={`${tpl.key}-${f.id}`} f={f} value={values[f.id] || ''} onChange={(v) => setValues({ ...values, [f.id]: v })} />) : null}
          <ErrorBox error={saveErr} />
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            {rep ? <Button variant="ghost" onClick={() => { fill(rep, null, templates); setEditing(false); setSaveErr(null); }}>Annuleren</Button> : null}
            <Button onClick={() => void save()} busy={busy}>✓ Verslag bewaren</Button>
          </div>
          {!rep ? <div className="muted small" style={{ marginTop: 6 }}>Na het bewaren kan je foto's toevoegen en de pdf openen.</div> : null}
        </section>
      ) : null}

      {type === 'bezoek' ? (
        <section className="section">
          <div className="muted small" style={{ marginBottom: 6 }}>Werd er ter plaatse toch gewerkt?</div>
          <Button variant="light" busy={busy} onClick={() => void changeType('werk', 'Er werd gewerkt? De afspraak wordt "Werk": je maakt een werkbon en een risicoanalyse (LMRA).')}>🔧 Toch gewerkt → werkbon</Button>
          {!rep ? <button className="linkbtn" style={{ marginLeft: 10 }} onClick={() => void changeType('taak', 'Geen klantbezoek? Als taak is er geen verslag nodig.')}>was een taak</button> : null}
        </section>
      ) : null}
    </Page>
  );
}

function VisitField({ f, value, onChange }: { f: TemplateField; value: string; onChange: (v: string) => void }) {
  const label = `${f.label}${f.required ? ' *' : ''}`;
  let input;
  if (f.type === 'textarea') input = <TextArea id={`vf-${f.id}`} rows={4} value={value} onChange={(e) => onChange(e.target.value)} />;
  else if (f.type === 'date') input = <Input id={`vf-${f.id}`} type="date" value={value} onChange={(e) => onChange(e.target.value)} />;
  else if (f.type === 'choice' || f.type === 'yesno') {
    const opts = f.type === 'yesno' ? ['ja', 'nee'] : f.options;
    input = (
      <div id={`vf-${f.id}`} className="chips" style={{ flexWrap: 'wrap' }}>
        {opts.map((o) => <button key={o} type="button" className={`chip${value === o ? ' on' : ''}`} onClick={() => onChange(value === o ? '' : o)}>{o}</button>)}
      </div>
    );
  } else input = <Input id={`vf-${f.id}`} value={value} onChange={(e) => onChange(e.target.value)} />;
  // keuzes zijn knoppen: geen <label> rond (anders klikt de hele rij)
  if (f.type === 'choice' || f.type === 'yesno') return <div className="field"><span className="field-label">{label}</span>{input}</div>;
  return <Field label={label}>{input}</Field>;
}
