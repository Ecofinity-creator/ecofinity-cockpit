import { useEffect, useMemo, useState } from 'react';
import { Button, ErrorBox, Field, Input, Page } from '../../core/ui';
import { navigate } from '../../core/router';
import { PhotoPicker } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { createRequest, loadMaterials, matches, type MaterialItem, type Supplier } from './api';

export function ReorderNew() {
  const [items, setItems] = useState<MaterialItem[] | null>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<MaterialItem | { free: string } | null>(null);
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  useEffect(() => { loadMaterials().then((d) => { setItems(d.items); setSuppliers(d.suppliers); }).catch((e) => { setItems([]); setError((e as Error).message); }); }, []);
  const hits = useMemo(() => (items && q.trim().length >= 2 ? items.filter((i) => matches(i, q)).slice(0, 15) : []), [items, q]);
  const supplierOf = (i: MaterialItem) => suppliers.find((s) => s.id === (i.supplier_id || i.wholesaler_id))?.name || null;
  const save = async () => {
    if (!picked) { setError('Kies welk materiaal op is.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await createRequest('free' in picked ? { description: picked.free, quantity: quantity.trim() || null, note: note.trim() || null } : { materialItemId: picked.id, quantity: quantity.trim() || null, note: note.trim() || null });
      for (const b of photos) await enqueuePhoto('bestelling', r.id, r.description, b, 'laatste uit het rek');
      navigate(`/bestellen/${r.id}?${r.duplicate ? 'dubbel=1' : 'nieuw=1'}`, true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <Page title="Laatste genomen" sub="Komt op de bestellijst" backTo="/bestellen">
      <div className="form">
        <Field label="Welk materiaal is (bijna) op? *">
          {picked ? (
            <div className="picked"><div>
              <b>{'free' in picked ? picked.free : picked.name}</b>
              <div className="muted small">{'free' in picked ? 'niet in de materiaallijst' : [picked.grp, supplierOf(picked) ? `bij ${supplierOf(picked)}` : 'nog geen leverancier'].join(' · ')}</div>
            </div><button type="button" className="linkbtn" onClick={() => setPicked(null)}>wijzig</button></div>
          ) : (
            <>
              <Input type="search" placeholder="Zoek, bv. kabelbinders, pu-schuim…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
              {!items ? <span className="field-hint">Materiaallijst laden…</span> : null}
              {q.trim().length >= 2 ? <div className="results">
                {hits.map((i) => <button type="button" key={i.id} className="result" onClick={() => setPicked(i)}><b>{i.name}</b><span className="muted small">{i.grp}{supplierOf(i) ? ` · ${supplierOf(i)}` : ''}</span></button>)}
                <button type="button" className="result" onClick={() => setPicked({ free: q.trim() })}>➕ "{q.trim()}" — staat niet in de lijst</button>
              </div> : null}
            </>
          )}
        </Field>
        <Field label="Hoeveel bestellen? (optioneel)"><Input value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="bv. 2 dozen, 10 stuks" /></Field>
        <Field label="Opmerking (optioneel)"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="bv. ander merk mag ook" /></Field>
        <div className="field"><span className="field-label">Foto van het etiket of het rek</span>
          {photos.length ? <div className="muted small">{photos.length} foto('s) klaar</div> : null}
          <PhotoPicker onPick={(b) => setPhotos([...photos, ...b])} />
          <span className="field-hint">Zo weet kantoor precies welk artikel (merk, maat, referentie).</span>
        </div>
        <ErrorBox error={error} />
        <Button busy={busy} onClick={() => void save()} className="btn-block">Op de bestellijst zetten</Button>
      </div>
    </Page>
  );
}
