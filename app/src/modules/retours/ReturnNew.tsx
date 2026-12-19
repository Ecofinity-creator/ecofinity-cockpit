import { useEffect, useState } from 'react';
import { Button, ErrorBox, Field, Input, Page, Select, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { PhotoPicker } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { createReturn, DESIRED, listSuppliers, REASONS, type Supplier } from './api';

export function ReturnNew() {
  const [f, setF] = useState({ supplierId: '', item: '', articleNo: '', quantity: '1', serial: '', reasonType: 'defect', reason: '', desiredOutcome: 'onbekend', orderRef: '', customer: '' });
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [sups, setSups] = useState<Supplier[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { listSuppliers().then(setSups).catch(() => setSups([])); }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    if (!f.supplierId || !f.item.trim()) { setError('Kies de leverancier en vul het artikel in.'); return; }
    if (f.reasonType === 'andere' && !f.reason.trim()) { setError('Geef een toelichting bij de reden.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await createReturn({ ...f, supplierId: Number(f.supplierId), item: f.item.trim(), reason: f.reason.trim() || null });
      for (const b of photos) await enqueuePhoto('retour', r.id, r.ref, b, 'bij aanmaak');
      navigate(`/retours/${r.id}?nieuw=1`, true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Page title="Nieuwe retour" backTo="/retours">
      <div className="form">
        <Field label="Leverancier *" hint={sups && !sups.length ? 'Nog geen leveranciers — kantoor voegt ze toe in de cockpit (Materiaal & leveranciers).' : undefined}>
          <Select value={f.supplierId} onChange={set('supplierId')} autoFocus>
            <option value="">— kies —</option>
            {(sups || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <Field label="Artikel *"><Input value={f.item} onChange={set('item')} placeholder="bv. Hydrobox EHST20D-VM2D" /></Field>
        <div className="grid2">
          <Field label="Artikelnummer"><Input value={f.articleNo} onChange={set('articleNo')} /></Field>
          <Field label="Aantal"><Input value={f.quantity} onChange={set('quantity')} inputMode="decimal" /></Field>
        </div>
        <Field label="Serienummer"><Input value={f.serial} onChange={set('serial')} /></Field>
        <div className="grid2">
          <Field label="Reden"><Select value={f.reasonType} onChange={set('reasonType')}>{Object.entries(REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
          <Field label="Gewenst"><Select value={f.desiredOutcome} onChange={set('desiredOutcome')}>{Object.entries(DESIRED).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        </div>
        <Field label="Wat is er mis?"><TextArea rows={3} value={f.reason} onChange={set('reason')} placeholder="foutcode, schade, wat werd verkeerd geleverd, …" /></Field>
        <Field label="Leveringsbon / factuur (optioneel)"><Input value={f.orderRef} onChange={set('orderRef')} /></Field>
        <Field label="Klant / project (optioneel)"><Input value={f.customer} onChange={set('customer')} /></Field>
        <div className="field"><span className="field-label">Foto's (schade, typeplaatje, …)</span>
          {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
          <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
        </div>
        <ErrorBox error={error} />
        <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
        <p className="muted small">Kantoor meldt de retour aan bij de leverancier en drukt het etiket met barcode af.</p>
      </div>
    </Page>
  );
}
