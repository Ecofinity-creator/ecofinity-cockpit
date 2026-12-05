import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Notice, Page, Row, Spinner, useToast } from '../../core/ui';
import { PhotoSection } from '../../core/PhotoSection';
import { fmtDate, fmtDateTime } from '../../core/format';
import { getRequest, STATUS_LABEL, STATUS_TONE, updateRequest, type ReorderRequest } from './api';

export function ReorderDetail({ id }: { id: number }) {
  const [r, setR] = useState<ReorderRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, showToast] = useToast();
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const load = useCallback(() => { getRequest(id).then((x) => { setR(x); setError(null); }).catch((e) => setError((e as Error).message)); }, [id]);
  useEffect(load, [load]);
  if (!r) return <Page title="Bestelling" backTo="/bestellen">{error ? <ErrorBox error={error} onRetry={load} /> : <Spinner />}</Page>;
  const received = async () => {
    if (!confirm(`"${r.description}" is binnen?`)) return;
    setBusy(true);
    try { setR(await updateRequest(r.id, { action: 'received' })); showToast('✓ Ontvangen'); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  return (
    <Page title={r.description} sub="Verbruiksmateriaal" backTo="/bestellen">
      {toast}
      {params.get('nieuw') ? <Notice>✓ Op de bestellijst gezet.{r.supplier_name ? ` Wordt besteld bij ${r.supplier_name}.` : ' Kantoor vult de leverancier nog in.'}</Notice> : null}
      {params.get('dubbel') ? <Notice tone="warn">Dit stond al op de lijst{r.requested_by ? ` (gemeld door ${r.requested_by} op ${fmtDate(r.requested_at)})` : ''}{r.status === 'besteld' ? ` en is al besteld op ${fmtDate(r.ordered_at)}` : ''}. Je foto wordt erbij gezet.</Notice> : null}
      <div className="detail-head"><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></div>
      <ErrorBox error={error} />
      <section className="section">
        <Row k="Materiaal">{r.material_name || r.description}{r.material_group ? <span className="muted"> · {r.material_group}</span> : null}</Row>
        <Row k="Leverancier">{r.supplier_name ? <>{r.supplier_name}{r.supplier_kind ? <span className="muted"> ({r.supplier_kind})</span> : null}</> : <span className="muted">⚠ nog in te vullen door kantoor</span>}</Row>
        {r.quantity ? <Row k="Hoeveel">{r.quantity}</Row> : null}
        {r.note ? <Row k="Opmerking">{r.note}</Row> : null}
        <Row k="Gemeld">{fmtDateTime(r.requested_at)}{r.requested_by ? ` · ${r.requested_by}` : ''}</Row>
        {r.ordered_at ? <Row k="Besteld">{fmtDateTime(r.ordered_at)}{r.ordered_by ? ` · ${r.ordered_by}` : ''}{r.order_ref ? ` · ref. ${r.order_ref}` : ''}</Row> : null}
        {r.received_at ? <Row k="Ontvangen">{fmtDateTime(r.received_at)}{r.received_by ? ` · ${r.received_by}` : ''}</Row> : null}
      </section>
      <PhotoSection kind="bestelling" entityId={r.id} label={r.description} captionHint="laatste uit het rek" />
      {r.status === 'besteld' ? <div className="actions"><Button busy={busy} onClick={() => void received()}>✓ Ontvangen</Button></div> : null}
    </Page>
  );
}
