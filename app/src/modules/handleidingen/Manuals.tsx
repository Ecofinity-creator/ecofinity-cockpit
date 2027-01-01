import { useEffect, useRef, useState } from 'react';
import { Card, Empty, ErrorBox, Input, Page, Spinner, useToast } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate } from '../../core/format';
import { FolderPlaces } from './Machines';
import { folderListing, manualPath, openFile, rootListing, searchManuals, type DocItem, type Listing } from './api';

const icon = (it: DocItem) => (it.isFolder ? '📁' : /pdf/i.test(it.mimeType || it.name) ? '📕' : /image/i.test(it.mimeType || '') ? '🖼' : '📄');
const isSafety = (name: string) => /veiligheid|vib|sds|msds|steekkaart/i.test(name);

function ItemRow({ it, onError, machine = false }: { it: DocItem; onError: (m: string) => void; machine?: boolean }) {
  const [busy, setBusy] = useState(false);
  const click = async () => {
    if (it.isFolder) { navigate(manualPath(it.id)); return; }
    // handleiding van een eigen machine: eerst tonen waar het toestel hoort te zitten
    if (!isSafety(it.name) && (machine || /^Machines \//.test(it.path || ''))) { navigate(`/machinetype/${encodeURIComponent(it.id)}`); return; }
    setBusy(true);
    try { await openFile(it.id); } catch (e) { onError((e as Error).message); }
    setBusy(false);
  };
  return (
    <Card onClick={() => void click()}>
      <div className="card-top"><b>{icon(it)} {it.name}</b>{busy ? <span className="muted small">openen…</span> : isSafety(it.name) ? <span className="badge badge-orange">⚠ veiligheid</span> : null}</div>
      <div className="card-meta">
        <span className="muted small">{it.path || (it.isFolder ? `${it.childCount ?? 0} item${it.childCount === 1 ? '' : 's'}` : fmtDate(it.modifiedAt))}</span>
      </div>
    </Card>
  );
}

/** Startpagina: zoeken + hoofdmap. */
export function ManualsHome() {
  const [q, setQ] = useState('');
  const [list, setList] = useState<Listing | null>(null);
  const [hits, setHits] = useState<DocItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, showToast] = useToast();
  const seq = useRef(0);
  useEffect(() => { rootListing().then(setList).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => {
    const term = q.trim(); const n = ++seq.current;
    if (term.length < 2) { setHits(null); return undefined; }
    const h = setTimeout(() => { searchManuals(term).then((r) => { if (n === seq.current) setHits(r.items); }).catch((e) => setError((e as Error).message)); }, 350);
    return () => clearTimeout(h);
  }, [q]);
  return (
    <Page title="Handleidingen" sub="Handleidingen en veiligheidssteekkaarten" backTo="/">
      {toast}
      <Input type="search" placeholder="Zoek toestel of product…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="muted small" style={{ margin: '6px 0 10px' }}>Of scan de QR-code op het toestel met ⌗ Scan.</div>
      {!hits ? <Card onClick={() => navigate('/machines')}><div className="card-top"><b>📍 Machines per voertuig</b></div><div className="card-meta"><span className="muted small">Waar hoort elk toestel te zitten?</span></div></Card> : null}
      <ErrorBox error={error} />
      {hits ? (hits.length ? hits.map((it) => <ItemRow key={it.id} it={it} onError={(m) => showToast(m, 'warn')} />) : <Empty>Niets gevonden.</Empty>)
        : list ? (list.items.length ? list.items.map((it) => <ItemRow key={it.id} it={it} onError={(m) => showToast(m, 'warn')} />) : <Empty>Nog geen handleidingen.</Empty>)
        : !error ? <Spinner /> : null}
    </Page>
  );
}

/** Eén toestel/map (ook het doel van een gescande QR-code). */
export function ManualFolder({ id }: { id: string }) {
  const [list, setList] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, showToast] = useToast();
  useEffect(() => { setList(null); setError(null); folderListing(id).then(setList).catch((e) => setError((e as Error).message)); }, [id]);
  const crumbs = (list && list.crumbs) || [];
  const inMachines = crumbs.length > 2 && /^machines?$/i.test(crumbs[1].name);
  const safety = list ? list.items.filter((it) => !it.isFolder && isSafety(it.name)) : [];
  const rest = list ? list.items.filter((it) => !safety.includes(it)) : [];
  return (
    <Page title={list ? list.folder.name : 'Handleiding'} sub={crumbs.length > 1 ? crumbs.slice(1, -1).map((c) => c.name).join(' / ') || 'Handleidingen' : undefined} backTo="/handleidingen">
      {toast}
      <ErrorBox error={error} />
      {!list && !error ? <Spinner /> : null}
      {inMachines ? <FolderPlaces id={id} /> : null}
      {safety.length ? <><div className="section-title">⚠ Veiligheid</div>{safety.map((it) => <ItemRow key={it.id} it={it} onError={(m) => showToast(m, 'warn')} />)}</> : null}
      {list ? (rest.length ? <>{safety.length ? <div className="section-title">Documenten</div> : null}{rest.map((it) => <ItemRow key={it.id} it={it} machine={inMachines} onError={(m) => showToast(m, 'warn')} />)}</> : !safety.length ? <Empty>Deze map is leeg.</Empty> : null) : null}
    </Page>
  );
}
