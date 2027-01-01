import { useEffect, useMemo, useState } from 'react';
import { Card, Empty, ErrorBox, Input, Page, Spinner, useToast } from '../../core/ui';
import { navigate } from '../../core/router';
import { machineFor, machineInfo, machineList, openFile, type DocRef, type Machine, type MachineFor, type MachineList } from './api';

const label = (m: Machine) => [m.brand, m.model].filter(Boolean).join(' ') || m.name;
const place = (m: Machine) => m.location || 'geen vaste plaats';

function DocButtons({ docs, safety, onError }: { docs: DocRef[]; safety: DocRef[]; onError: (m: string) => void }) {
  const open = (id: string) => { openFile(id).catch((e) => onError((e as Error).message)); };
  return <>
    {safety.map((d) => <Card key={d.id} onClick={() => open(d.id)}><div className="card-top"><b>⚠ {d.name.replace(/\.pdf$/i, '')}</b><span className="badge badge-orange">veiligheid</span></div></Card>)}
    {docs.map((d) => <Card key={d.id} onClick={() => open(d.id)}><div className="card-top"><b>📕 Handleiding {d.name.replace(/\.pdf$/i, '')}</b></div></Card>)}
  </>;
}

/** "Waar hoort dit?": elk toestel met zijn vaste plaats. */
export function PlaceList({ units, current }: { units: Machine[]; current?: number }) {
  return <>{units.map((m) => (
    <Card key={m.id} onClick={m.id === current ? undefined : () => navigate(`/machine/${m.id}`)}>
      <div className="card-top"><b>📍 {place(m)}</b></div>
      <div className="card-meta"><span className="muted small">{label(m)} · {m.name}{m.serial ? ` · nr. ${m.serial}` : ''}</span></div>
    </Card>))}</>;
}

/** Blok op een map van Handleidingen / Machines (bv. na het scannen van de sticker "Haakse Slijper"). */
export function FolderPlaces({ id }: { id: string }) {
  const [d, setD] = useState<MachineFor | null>(null);
  useEffect(() => { setD(null); machineFor(id).then(setD).catch(() => setD(null)); }, [id]);
  if (!d || !d.units.length) return null;
  return <><div className="section-title">📍 Waar hoort dit?</div><PlaceList units={d.units} /><div className="section-title">Documenten</div></>;
}

/** Eén handleiding onder Machines: documenten + waar die toestellen horen te zitten. */
export function MachineType({ id }: { id: string }) {
  const [d, setD] = useState<MachineFor | null>(null); const [error, setError] = useState<string | null>(null); const [toast, showToast] = useToast();
  useEffect(() => { setD(null); setError(null); machineFor(id).then(setD).catch((e) => setError((e as Error).message)); }, [id]);
  return (
    <Page title={d && d.item ? d.item.name.replace(/\.pdf$/i, '') : 'Machine'} sub={d && d.item ? d.item.path.replace(/^Machines \/ /, '') : undefined} backTo="/handleidingen">
      {toast}<ErrorBox error={error} />
      {!d && !error ? <Spinner /> : null}
      {d ? <>
        <div className="section-title">📍 Waar hoort dit?</div>
        {d.units.length ? <PlaceList units={d.units} /> : <Empty>Dit toestel staat nog niet in de machinelijst.</Empty>}
        <div className="section-title">Documenten</div>
        <DocButtons docs={d.docs} safety={d.safety} onError={(m) => showToast(m, 'warn')} />
      </> : null}
    </Page>
  );
}

/** Eén toestel (doel van de sticker op de machine zelf). */
export function MachineUnit({ id }: { id: string }) {
  const [d, setD] = useState<{ machine: Machine; same: Machine[] } | null>(null); const [error, setError] = useState<string | null>(null); const [toast, showToast] = useToast();
  useEffect(() => { setD(null); setError(null); machineInfo(id).then(setD).catch((e) => setError((e as Error).message)); }, [id]);
  const m = d && d.machine;
  return (
    <Page title={m ? label(m) : 'Machine'} sub={m ? `${m.name}${m.serial ? ` · nr. ${m.serial}` : ''}` : undefined} backTo="/machines">
      {toast}<ErrorBox error={error} />
      {!d && !error ? <Spinner /> : null}
      {m ? <>
        <Card><div className="muted small">Dit toestel hoort in</div><div style={{ fontSize: 22, fontWeight: 700, margin: '4px 0' }}>📍 {place(m)}</div>{m.locationNote ? <div className="muted small">{m.locationNote}</div> : null}{m.note ? <div className="small" style={{ marginTop: 6 }}>{m.note}</div> : null}</Card>
        <div className="section-title">Documenten</div>
        {m.docs.length || m.safety.length ? <DocButtons docs={m.docs} safety={m.safety} onError={(t) => showToast(t, 'warn')} /> : <Empty>Geen handleiding gevonden.</Empty>}
        {d.same.length ? <><div className="section-title">Zelfde type elders</div><PlaceList units={d.same} /></> : null}
      </> : null}
    </Page>
  );
}

/** Alle machines per voertuig / magazijn. */
export function MachinesHome() {
  const [d, setD] = useState<MachineList | null>(null); const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState(''); const [loc, setLoc] = useState<string>(() => { try { return sessionStorage.getItem('mach-loc') || ''; } catch { return ''; } });
  useEffect(() => { machineList().then(setD).catch((e) => setError((e as Error).message)); }, []);
  const pick = (v: string) => { setLoc(v); try { sessionStorage.setItem('mach-loc', v); } catch { /* niet erg */ } };
  const words = q.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const hits = useMemo(() => (d ? d.items.filter((m) => { const t = `${m.brand || ''} ${m.name} ${m.model || ''} ${m.serial || ''} ${m.location || ''}`.toLowerCase(); const flat = t.replace(/[^a-z0-9]+/g, ''); return words.every((w) => t.includes(w) || flat.includes(w)); }) : []), [d, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const places = d ? d.locations.map((l) => ({ ...l, n: d.items.filter((m) => m.locationId === l.id && !m.accessory).length })).filter((l) => l.n) : [];
  const shown = words.length ? hits : loc && d ? d.items.filter((m) => String(m.locationId) === loc) : [];
  const row = (m: Machine) => <Card key={m.id} onClick={() => navigate(`/machine/${m.id}`)}><div className="card-top"><b>{label(m)}</b>{words.length ? <span className="muted small">📍 {place(m)}</span> : null}</div><div className="card-meta"><span className="muted small">{m.name}{m.serial ? ` · nr. ${m.serial}` : ''}</span></div></Card>;
  const main = shown.filter((m) => !m.accessory); const acc = shown.filter((m) => m.accessory);
  return (
    <Page title="Machines" sub="Waar hoort elk toestel te zitten?" backTo="/handleidingen">
      <Input type="search" placeholder="Zoek machine, type of serienummer…" value={q} onChange={(e) => setQ(e.target.value)} />
      <ErrorBox error={error} />
      {!d && !error ? <Spinner /> : null}
      {d && !words.length ? places.filter((l) => !loc || !places.some((x) => String(x.id) === loc) || String(l.id) === loc).map((l) => <Card key={l.id} onClick={() => pick(loc === String(l.id) ? '' : String(l.id))}><div className="card-top"><b>{loc === String(l.id) ? '▾' : '▸'} 📍 {l.name}</b><span className="badge badge-grey">{l.n}</span></div>{l.note ? <div className="card-meta"><span className="muted small">{l.note}</span></div> : null}
      </Card>) : null}
      {d && (words.length || loc) ? <>
        <div className="section-title">{words.length ? 'Gevonden' : `In ${(places.find((l) => String(l.id) === loc) || { name: '' }).name}`}</div>
        {main.map(row)}
        {acc.length ? <><div className="section-title">Accu's en laders ({acc.length})</div>{acc.map(row)}</> : null}
        {!shown.length ? <Empty>Niets gevonden.</Empty> : null}
      </> : null}
    </Page>
  );
}
