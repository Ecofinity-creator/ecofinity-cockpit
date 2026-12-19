import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Field, Input, Notice, Page, Row, Sheet, Spinner, useToast } from '../../core/ui';
import { PhotoPicker, PhotoSection } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { useAuth } from '../../core/auth';
import { daysSince, fmtDate, fmtDateTime, isoDay, todayIso } from '../../core/format';
import { DESIRED, getReturn, OPEN, OUTCOMES, qty, REASONS, STATUS_LABEL, STATUS_TONE, updateReturn, type SupplierReturn } from './api';

type SheetKind = 'pickedUp' | 'replaced' | 'credit' | 'edit';

export function ReturnDetail({ id }: { id: number }) {
  const [r, setR] = useState<SupplierReturn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [toast, showToast] = useToast();
  const { user } = useAuth();
  const manager = !!user && user.role !== 'user';
  const isNew = location.hash.includes('nieuw=1');
  const load = useCallback(() => { getReturn(id).then((x) => { setR(x); setError(null); }).catch((e) => setError((e as Error).message)); }, [id]);
  useEffect(() => { load(); }, [load]);
  if (!r) return <Page title="Retour" backTo="/retours">{error ? <ErrorBox error={error} onRetry={load} /> : <Spinner />}</Page>;
  const open = OPEN.includes(r.status);
  const done = (x: SupplierReturn, msg: string) => { setR(x); setSheet(null); showToast(msg); };
  return (
    <Page title={r.ref} sub={`→ ${r.supplier_name}`} backTo="/retours">
      {toast}
      {isNew ? <Notice>✓ Retour {r.ref} aangemaakt. Kantoor meldt ze aan bij de leverancier.</Notice> : null}
      <div className="detail-head">
        <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
        {r.status === 'opgehaald' ? <span className="muted">sinds {fmtDate(r.picked_up_at)} · {daysSince(r.picked_up_at)} d.</span> : null}
      </div>
      {r.status === 'aangemeld' ? <div className="loc-banner">🚚 {r.pickup_planned_on ? <>Ophaling op <b>{fmtDate(r.pickup_planned_on)}</b></> : 'Wacht op ophaling'}{r.carrier ? ` · ${r.carrier}` : ''}</div> : null}
      <section className="section">
        <div className="defect">{qty(r.quantity)}× {r.item}</div>
        {r.article_no ? <Row k="Artikelnr.">{r.article_no}</Row> : null}
        {r.serial ? <Row k="Serienummer">{r.serial}</Row> : null}
        <Row k="Reden">{REASONS[r.reason_type] || r.reason_type}{r.reason ? ` — ${r.reason}` : ''}</Row>
        <Row k="Gewenst">{DESIRED[r.desired_outcome] || '—'}</Row>
        {r.supplier_rma ? <Row k="Retournr. leverancier">{r.supplier_rma}</Row> : null}
        {r.return_note_no ? <Row k="Retourbon">{r.return_note_no}</Row> : null}
        {r.order_ref ? <Row k="Oorspr. levering">{r.order_ref}</Row> : null}
        {r.customer ? <Row k="Klant / project">{r.customer}</Row> : null}
        <Row k="Aangemaakt">{fmtDate(r.created_at)}{r.created_by ? ` · ${r.created_by}` : ''}</Row>
        {r.outcome ? <Row k="Afhandeling">{OUTCOMES[r.outcome] || r.outcome}{r.outcome === 'vervanging' ? ` · ${fmtDate(r.replacement_delivered_on)}${r.replacement_serial ? ` · SN ${r.replacement_serial}` : ''}` : ''}{r.outcome === 'creditnota' ? ` · ${r.credit_note_no || ''}` : ''}{r.outcome_note ? ` · ${r.outcome_note}` : ''}</Row> : null}
      </section>
      <PhotoSection kind="retour" entityId={r.id} label={r.ref} />
      {open ? (
        <div className="actions">
          {['aangemaakt', 'aangemeld'].includes(r.status) ? <Button onClick={() => setSheet('pickedUp')}>✓ Opgehaald / afgegeven</Button> : null}
          {r.status === 'opgehaald' ? <Button onClick={() => setSheet('replaced')}>✓ Vervangtoestel binnen</Button> : null}
          {r.status === 'opgehaald' && manager ? <Button variant="ghost" onClick={() => setSheet('credit')}>Creditnota binnen</Button> : null}
          <Button variant="ghost" onClick={() => setSheet('edit')}>Retournr. / ophaling</Button>
        </div>
      ) : null}
      <section className="section">
        <button className="linkbtn" onClick={() => setShowLog(!showLog)}>{showLog ? '▾' : '▸'} Historiek ({(r.events || []).length})</button>
        {showLog ? <ul className="log">{(r.events || []).map((e, i) => <li key={i}><span className="muted">{fmtDateTime(e.at)}</span> <b>{e.event}</b>{e.detail ? ` — ${e.detail}` : ''}{e.author ? <span className="muted"> ({e.author})</span> : null}</li>)}</ul> : null}
      </section>
      {sheet === 'pickedUp' ? <PickupSheet r={r} onClose={() => setSheet(null)} onDone={(x) => done(x, '✓ Ophaling geregistreerd')} /> : null}
      {sheet === 'replaced' ? <ReplacedSheet r={r} onClose={() => setSheet(null)} onDone={(x) => done(x, '✓ Vervangtoestel geregistreerd')} /> : null}
      {sheet === 'credit' ? <CreditSheet r={r} onClose={() => setSheet(null)} onDone={(x) => done(x, '✓ Creditnota geregistreerd')} /> : null}
      {sheet === 'edit' ? <EditSheet r={r} onClose={() => setSheet(null)} onDone={(x) => done(x, '✓ Opgeslagen')} /> : null}
    </Page>
  );
}

interface SheetProps { r: SupplierReturn; onClose: () => void; onDone: (r: SupplierReturn) => void }

function useSave(r: SupplierReturn, onDone: (x: SupplierReturn) => void) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const run = async (body: Record<string, unknown>, photos: Blob[] = [], caption: string | null = null) => {
    setBusy(true); setError(null);
    try {
      const x = await updateReturn(r.id, body);
      for (const b of photos) await enqueuePhoto('retour', r.id, r.ref, b, caption);
      onDone(x);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return { busy, error, setError, run };
}

function Photos({ photos, setPhotos, label }: { photos: Blob[]; setPhotos: (b: Blob[]) => void; label: string }) {
  return (
    <div className="field"><span className="field-label">{label}</span>
      {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
      <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
    </div>
  );
}

function PickupSheet({ r, onClose, onDone }: SheetProps) {
  const [date, setDate] = useState(todayIso());
  const [bon, setBon] = useState(r.return_note_no || '');
  const [rma, setRma] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const s = useSave(r, onDone);
  return (
    <Sheet title="Opgehaald / afgegeven" onClose={onClose}>
      <Field label="Op"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <Field label="Nummer retourbon"><Input value={bon} onChange={(e) => setBon(e.target.value)} placeholder="staat op de bon van de chauffeur" /></Field>
      {!r.supplier_rma ? <Field label="Retournummer leverancier (indien gekend)"><Input value={rma} onChange={(e) => setRma(e.target.value)} /></Field> : null}
      <Photos photos={photos} setPhotos={setPhotos} label="Foto van de getekende retourbon" />
      <ErrorBox error={s.error} />
      <Button busy={s.busy} className="btn-block" onClick={() => void s.run({ action: 'pickedUp', date, ...(bon.trim() ? { returnNoteNo: bon.trim() } : {}), ...(rma.trim() ? { supplierRma: rma.trim() } : {}) }, photos, 'retourbon')}>Opslaan</Button>
    </Sheet>
  );
}

function ReplacedSheet({ r, onClose, onDone }: SheetProps) {
  const [date, setDate] = useState(todayIso());
  const [sn, setSn] = useState('');
  const [note, setNote] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const s = useSave(r, onDone);
  return (
    <Sheet title="Vervangtoestel binnen" onClose={onClose}>
      <Field label="Geleverd op"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <Field label="Serienummer vervangtoestel"><Input value={sn} onChange={(e) => setSn(e.target.value)} /></Field>
      <Field label="Opmerking"><Input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <Photos photos={photos} setPhotos={setPhotos} label="Foto (typeplaatje, leveringsbon)" />
      <ErrorBox error={s.error} />
      <Button busy={s.busy} className="btn-block" onClick={() => void s.run({ action: 'replaced', date, ...(sn.trim() ? { replacementSerial: sn.trim() } : {}), ...(note.trim() ? { replacementNote: note.trim() } : {}) }, photos, 'vervangtoestel')}>Opslaan</Button>
    </Sheet>
  );
}

function CreditSheet({ r, onClose, onDone }: SheetProps) {
  const [nr, setNr] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const s = useSave(r, onDone);
  return (
    <Sheet title="Creditnota binnen" onClose={onClose}>
      <Field label="Nummer creditnota *"><Input value={nr} onChange={(e) => setNr(e.target.value)} /></Field>
      <Field label="Bedrag excl. btw"><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="bv. 1.234,50" /></Field>
      <Field label="Datum"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <ErrorBox error={s.error} />
      <Button busy={s.busy} className="btn-block" onClick={() => { if (!nr.trim()) { s.setError('Vul het nummer van de creditnota in.'); return; } void s.run({ action: 'credit', creditNoteNo: nr.trim(), date, ...(amount.trim() ? { creditAmount: amount.trim() } : {}) }); }}>Opslaan</Button>
    </Sheet>
  );
}

function EditSheet({ r, onClose, onDone }: SheetProps) {
  const [rma, setRma] = useState(r.supplier_rma || '');
  const [pick, setPick] = useState(isoDay(r.pickup_planned_on) || '');
  const [carrier, setCarrier] = useState(r.carrier || '');
  const s = useSave(r, onDone);
  return (
    <Sheet title="Retournummer & ophaling" onClose={onClose}>
      <Field label="Retournummer leverancier (RMA)"><Input value={rma} onChange={(e) => setRma(e.target.value)} /></Field>
      <Field label="Ophaling gepland op"><Input type="date" value={pick} onChange={(e) => setPick(e.target.value)} /></Field>
      <Field label="Vervoerder / wie haalt op"><Input value={carrier} onChange={(e) => setCarrier(e.target.value)} placeholder="bv. DPD, chauffeur Facq" /></Field>
      <ErrorBox error={s.error} />
      <Button busy={s.busy} className="btn-block" onClick={() => void s.run({ supplierRma: rma.trim() || null, pickupDate: pick || null, carrier: carrier.trim() || null })}>Opslaan</Button>
    </Sheet>
  );
}
