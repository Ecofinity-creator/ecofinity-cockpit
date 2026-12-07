import { useEffect, useState } from 'react';
import { Badge, Button, Card, Empty, ErrorBox, Field, Page, Sheet, Spinner, TextArea, useToast } from '../../core/ui';
import { navigate } from '../../core/router';
import { fmtDate, fmtDateTime } from '../../core/format';
import { PhotoSection } from '../../core/PhotoSection';
import { getCustomer, resolvePoint, type CustomerPoints as Data, type Outcome, type Point } from './api';

const LABEL: Record<Outcome, string> = { opgelost: '✓ Opgelost', 'niet-opgelost': '✗ Niet opgelost', geschrapt: 'Niet meer nodig', heropen: 'Heropenen' };

export function CustomerPoints({ customerKey }: { customerKey: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<{ point: Point; outcome: Outcome } | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [pickProject, setPickProject] = useState(false);
  const [toast, showToast] = useToast();
  const load = () => { getCustomer(customerKey).then((r) => { setData(r); setError(null); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, [customerKey]);

  const ask = (point: Point, outcome: Outcome) => { setSheet({ point, outcome }); setNote(''); setSheetErr(null); };
  const confirm = async () => {
    if (!sheet) return;
    if ((sheet.outcome === 'niet-opgelost' || sheet.outcome === 'geschrapt') && !note.trim()) { setSheetErr('Geef een korte reden.'); return; }
    setBusy(true);
    try {
      await resolvePoint(sheet.point.id, sheet.outcome, note.trim() || null);
      showToast(sheet.outcome === 'opgelost' ? 'Punt afgevinkt ✓' : sheet.outcome === 'niet-opgelost' ? 'Genoteerd: blijft open' : 'Bewaard');
      setSheet(null); load();
    } catch (e) { setSheetErr((e as Error).message); }
    setBusy(false);
  };

  const open = (data ? data.points : []).filter((p) => p.status === 'open');
  const closed = (data ? data.points : []).filter((p) => p.status !== 'open');
  const newFor = (pr: { projectId: string; title: string }) => navigate(`/punten/nieuw?project=${encodeURIComponent(pr.projectId)}&klant=${encodeURIComponent((data && data.customer) || '')}&titel=${encodeURIComponent(pr.title || '')}`);
  return (
    <Page title={data && data.customer ? data.customer : 'Openstaande punten'} sub="Openstaande punten" backTo="/punten">
      {toast}
      <ErrorBox error={error} onRetry={load} />
      {!data && !error ? <Spinner /> : null}
      {data ? (
        <>
          {data.visits.map((v) => <div key={v.eventId} className="notice notice-ok">📅 {fmtDate(v.date)}{v.start ? ` ${v.start}` : ''} — {v.title}{v.users ? ` · 👷 ${v.users}` : ''}</div>)}
          <div className="section-title">Nog te doen ({open.length})</div>
          {!open.length ? <Empty>Alles is afgewerkt bij deze klant. 👍</Empty> : null}
          {open.map((p) => (
            <Card key={p.id} tone={p.attempts.length ? 'warn' : undefined}>
              <div style={{ fontWeight: 600, whiteSpace: 'pre-wrap' }}>{p.text}</div>
              {p.material ? <div style={{ marginTop: 4 }}><Badge tone="orange">🧰 mee te nemen</Badge> {p.material}</div> : null}
              {p.attempts.length ? <div className="muted small" style={{ marginTop: 4 }}>✗ {p.attempts.length}× niet opgelost — laatst: {p.attempts[p.attempts.length - 1].note}</div> : null}
              <div className="card-meta"><span>{p.projectTitle || ''}</span><span>{p.createdBy || ''} · {fmtDate(p.createdAt)}</span></div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <Button onClick={() => ask(p, 'opgelost')}>✓ Opgelost</Button>
                <Button variant="light" onClick={() => ask(p, 'niet-opgelost')}>✗ Niet opgelost</Button>
                <button className="linkbtn" onClick={() => setOpenId(openId === p.id ? null : p.id)}>📷 foto's{p.photos ? ` (${p.photos})` : ''}</button>
              </div>
              {openId === p.id ? <PhotoSection kind="punt" entityId={p.id} label={`Punt ${p.customer}`} title="Foto's bij dit punt" /> : null}
            </Card>
          ))}
          {data.projects.length ? (
            <Button variant="light" onClick={() => (data.projects.length === 1 ? newFor(data.projects[0]) : setPickProject(true))}>＋ Punt toevoegen bij deze klant</Button>
          ) : null}
          {closed.length ? (
            <>
              <div className="section-title" style={{ marginTop: 16 }}>Recent afgesloten</div>
              {closed.map((p) => (
                <Card key={p.id}>
                  <div className="muted" style={{ textDecoration: 'line-through' }}>{p.text}</div>
                  <div className="card-meta"><span>{p.status === 'opgelost' ? '✓ opgelost' : 'niet meer nodig'} {fmtDateTime(p.closedAt)}{p.closedBy ? ` · ${p.closedBy}` : ''}</span>
                    <button className="linkbtn" onClick={() => ask(p, 'heropen')}>heropenen</button></div>
                </Card>
              ))}
            </>
          ) : null}
        </>
      ) : null}
      {pickProject && data ? (
        <Sheet title="Bij welk project?" onClose={() => setPickProject(false)}>
          {data.projects.map((pr) => <button key={pr.projectId} className="result" style={{ width: '100%' }} onClick={() => newFor(pr)}><b>{pr.title || pr.projectId}</b></button>)}
        </Sheet>
      ) : null}
      {sheet ? (
        <Sheet title={LABEL[sheet.outcome]} onClose={() => setSheet(null)}>
          <div style={{ marginBottom: 8 }}>{sheet.point.text}</div>
          {sheet.outcome !== 'heropen' ? (
            <Field label={sheet.outcome === 'opgelost' ? 'Notitie (optioneel)' : 'Waarom?'}>
              <TextArea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={sheet.outcome === 'niet-opgelost' ? 'bv. onderdeel nog niet geleverd' : ''} />
            </Field>
          ) : null}
          <ErrorBox error={sheetErr} />
          <Button onClick={() => void confirm()} busy={busy}>{LABEL[sheet.outcome]}</Button>
        </Sheet>
      ) : null}
    </Page>
  );
}
