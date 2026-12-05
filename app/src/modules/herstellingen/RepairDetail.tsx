import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Select, Sheet, Spinner, TextArea, useToast } from '../../core/ui';
import { PhotoSection } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { PhotoPicker } from '../../core/PhotoSection';
import { daysSince, fmtDate, fmtDateTime, todayIso } from '../../core/format';
import { getRepair, listLocations, locationLabel, STATUS_LABEL, STATUS_TONE, updateRepair, type Location, type Repair } from './api';

export function RepairDetail({ id }: { id: number }) {
  const [r, setR] = useState<Repair | null>(null);
  const [locs, setLocs] = useState<Location[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'return' | 'edit' | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [toast, showToast] = useToast();
  const isNew = location.hash.includes('nieuw=1');
  const load = useCallback(() => { getRepair(id).then((x) => { setR(x); setError(null); }).catch((e) => setError((e as Error).message)); }, [id]);
  useEffect(() => { load(); listLocations().then(setLocs).catch(() => {}); }, [load]);
  if (!r) return <Page title="Herstelling" backTo="/herstellingen">{error ? <ErrorBox error={error} onRetry={load} /> : <Spinner />}</Page>;
  const days = daysSince(r.sent_at);
  return (
    <Page title={r.ref} sub={`${r.brand} ${r.model || ''}`} backTo="/herstellingen">
      {toast}
      {isNew ? <Notice>✓ Herstelling {r.ref} ingegeven. Kantoor neemt het van hier over.</Notice> : null}
      <div className="detail-head">
        <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
        {r.status === 'bij_hersteller' ? <span className="muted">sinds {fmtDate(r.sent_at)} · {days} d.</span> : null}
      </div>
      {r.location ? <div className="loc-banner">📍 Terug naar: <b>{locationLabel(locs, r.location)}</b></div> : null}
      <section className="section">
        <div className="defect">{r.defect}</div>
        <Row k="Merk / type">{r.brand} {r.model || ''}</Row>
        {r.serial ? <Row k="Serienummer">{r.serial}</Row> : null}
        {r.owner ? <Row k="Eigenaar">{r.owner}</Row> : null}
        <Row k="Hersteller">{r.repairer_name || <span className="muted">nog niet gekozen</span>}</Row>
        {r.repairer_ref ? <Row k="Ref. hersteller">{r.repairer_ref}</Row> : null}
        <Row k="Ingegeven">{fmtDate(r.created_at)}{r.reported_by ? ` · ${r.reported_by}` : ''}</Row>
        {r.returned_at ? <Row k="Terug op">{fmtDate(r.returned_at)}{r.return_note ? ` · ${r.return_note}` : ''}</Row> : null}
        {r.note ? <Row k="Opmerking">{r.note}</Row> : null}
      </section>
      <PhotoSection kind="herstelling" entityId={r.id} label={r.ref} />
      <div className="actions">
        {r.status === 'bij_hersteller' ? <Button onClick={() => setSheet('return')}>✓ Teruggekomen</Button> : null}
        {['gemeld', 'te_verzenden', 'bij_hersteller'].includes(r.status) ? <Button variant="ghost" onClick={() => setSheet('edit')}>Locatie / ref. hersteller</Button> : null}
      </div>
      <section className="section">
        <button className="linkbtn" onClick={() => setShowLog(!showLog)}>{showLog ? '▾' : '▸'} Historiek ({(r.events || []).length})</button>
        {showLog ? <ul className="log">{(r.events || []).map((e, i) => <li key={i}><span className="muted">{fmtDateTime(e.at)}</span> <b>{e.event}</b>{e.detail ? ` — ${e.detail}` : ''}{e.author ? <span className="muted"> ({e.author})</span> : null}</li>)}</ul> : null}
      </section>
      {sheet === 'return' ? <ReturnSheet r={r} locs={locs} onClose={() => setSheet(null)} onDone={(x) => { setR(x); setSheet(null); showToast('✓ Teruggekomen geregistreerd'); }} /> : null}
      {sheet === 'edit' ? <EditSheet r={r} locs={locs} onClose={() => setSheet(null)} onDone={(x) => { setR(x); setSheet(null); showToast('✓ Opgeslagen'); }} /> : null}
    </Page>
  );
}

function ReturnSheet({ r, locs, onClose, onDone }: { r: Repair; locs: Location[]; onClose: () => void; onDone: (r: Repair) => void }) {
  const [date, setDate] = useState(todayIso());
  const [ref, setRef] = useState('');
  const [note, setNote] = useState('');
  const [loc, setLoc] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      const body: Record<string, unknown> = { action: 'returned', date, returnNote: note.trim() || null };
      if (!r.repairer_ref && ref.trim()) body.repairerRef = ref.trim();
      if (!r.location && loc) body.location = loc;
      const x = await updateRepair(r.id, body);
      for (const b of photos) await enqueuePhoto('herstelling', r.id, r.ref, b, 'bij terugkomst');
      onDone(x);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet title="Teruggekomen" onClose={onClose}>
      {r.location ? <div className="loc-banner">📍 Terug naar: <b>{locationLabel(locs, r.location)}</b></div> : (
        <Field label="Locatie (terug naar)"><Select value={loc} onChange={(e) => setLoc(e.target.value)}><option value="">— kies —</option>{locs.map((l) => <option key={l.id} value={l.name}>{l.name}{l.note ? ` — ${l.note}` : ''}</option>)}</Select></Field>
      )}
      <Field label="Terug op"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      {!r.repairer_ref ? <Field label="Referentie van de hersteller"><Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="RMA, ordernummer, …" /></Field> : null}
      <Field label="Wat werd er gedaan? (optioneel)"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="bv. motor vervangen, onder garantie" /></Field>
      <div className="field"><span className="field-label">Foto (optioneel)</span>
        {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
        <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
      </div>
      <ErrorBox error={error} />
      <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
    </Sheet>
  );
}

function EditSheet({ r, locs, onClose, onDone }: { r: Repair; locs: Location[]; onClose: () => void; onDone: (r: Repair) => void }) {
  const [loc, setLoc] = useState(r.location || '');
  const [ref, setRef] = useState(r.repairer_ref || '');
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const known = !r.location || locs.some((l) => l.name === r.location);
  const save = async () => {
    setBusy(true); setError(null);
    try { onDone(await updateRepair(r.id, { location: loc || null, repairerRef: ref.trim() || null })); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Sheet title="Wijzigen" onClose={onClose}>
      <Field label="Locatie (terug naar)">
        <Select value={loc} onChange={(e) => setLoc(e.target.value)}>
          <option value="">— kies —</option>
          {!known ? <option value={r.location || ''}>{r.location} (niet meer in de lijst)</option> : null}
          {locs.map((l) => <option key={l.id} value={l.name}>{l.name}{l.note ? ` — ${l.note}` : ''}</option>)}
        </Select>
      </Field>
      <Field label="Referentie van de hersteller"><Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="RMA, ordernummer, …" /></Field>
      <ErrorBox error={error} />
      <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
    </Sheet>
  );
}
