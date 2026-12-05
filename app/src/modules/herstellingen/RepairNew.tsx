import { useEffect, useState } from 'react';
import { Button, ErrorBox, Field, Input, Page, Select, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { PhotoPicker } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { createRepair, listLocations, type Location } from './api';

export function RepairNew() {
  const [f, setF] = useState({ brand: '', model: '', serial: '', defect: '', owner: '', location: '', note: '' });
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [locs, setLocs] = useState<Location[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { listLocations().then(setLocs).catch(() => setLocs([])); }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    if (!f.brand.trim() || !f.defect.trim()) { setError('Vul minstens het merk in en wat eraan scheelt.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await createRepair({ brand: f.brand.trim(), model: f.model.trim() || null, serial: f.serial.trim() || null, defect: f.defect.trim(), owner: f.owner.trim() || null, location: f.location || null, note: f.note.trim() || null });
      for (const b of photos) await enqueuePhoto('herstelling', r.id, r.ref, b, 'bij melding');
      navigate(`/herstellingen/${r.id}?nieuw=1`, true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Page title="Nieuwe herstelling" backTo="/herstellingen">
      <div className="form">
        <Field label="Merk *"><Input value={f.brand} onChange={set('brand')} placeholder="bv. Hilti, Makita, Testo" autoFocus /></Field>
        <div className="grid2">
          <Field label="Type / model"><Input value={f.model} onChange={set('model')} /></Field>
          <Field label="Serienummer"><Input value={f.serial} onChange={set('serial')} /></Field>
        </div>
        <Field label="Wat scheelt eraan? *"><TextArea rows={4} value={f.defect} onChange={set('defect')} placeholder="Wat doet het (niet), sinds wanneer, …" /></Field>
        <Field label="Locatie (terug naar)" hint={locs && !locs.length ? 'Nog geen locaties ingesteld in de cockpit.' : undefined}>
          <Select value={f.location} onChange={set('location')}>
            <option value="">— kies —</option>
            {(locs || []).map((l) => <option key={l.id} value={l.name}>{l.name}{l.note ? ` — ${l.note}` : ''}</option>)}
          </Select>
        </Field>
        <Field label="Van wie is het toestel? (optioneel)"><Input value={f.owner} onChange={set('owner')} placeholder="eigen toestel, of naam van de klant" /></Field>
        <Field label="Opmerking"><Input value={f.note} onChange={set('note')} /></Field>
        <div className="field"><span className="field-label">Foto's</span>
          {photos.length ? <div className="thumbs">{photos.map((b, i) => <LocalPreview key={i} blob={b} onRemove={() => setPhotos(photos.filter((_, j) => j !== i))} />)}</div> : null}
          <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
        </div>
        <ErrorBox error={error} />
        <Button busy={busy} onClick={() => void save()} className="btn-block">Opslaan</Button>
        <p className="muted small">Kantoor kiest daarna de hersteller, drukt het label af en vraagt de herstelling aan.</p>
      </div>
    </Page>
  );
}
function LocalPreview({ blob, onRemove }: { blob: Blob; onRemove: () => void }) {
  const [src] = useState(() => URL.createObjectURL(blob));
  useEffect(() => () => URL.revokeObjectURL(src), [src]);
  return <div className="thumb thumb-local"><img src={src} alt="" /><button className="thumb-x" type="button" onClick={onRemove}>×</button></div>;
}
