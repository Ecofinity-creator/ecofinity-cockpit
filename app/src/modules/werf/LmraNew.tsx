import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, ErrorBox, Input, Notice, Page, Spinner, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { useAuth } from '../../core/auth';
import { PhotoPicker } from '../../core/PhotoSection';
import { SignaturePad } from '../../core/SignaturePad';
import { sendOrQueue } from '../../core/outbox';
import { fmtDate } from '../../core/format';
import { listEmployees, matchEmployee, type Employee } from '../uitleningen/api';
import { getProjectPoints, customerPath, type Point } from '../punten/api';
import { RESULT, evaluate, findProjects, getChecklist, lmraForEvent, type Answer, type Checklist, type LmraProject, type Question, type Result } from './api';

const STEPS = ['Werf', 'Vragen', 'Ploeg', 'Handtekening', 'Versturen'];
const blobToDataUrl = (b: Blob) => new Promise<string>((ok, ko) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => ko(r.error); r.readAsDataURL(b); });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);

export function LmraNew() {
  const { user } = useAuth();
  const [step, setStep] = useState(0);
  const [checklist, setChecklist] = useState<Checklist | null>(null);
  const [project, setProject] = useState<LmraProject | null>(null);
  const [blocks, setBlocks] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [photos, setPhotos] = useState<{ questionId: string; data: string }[]>([]);
  const [emps, setEmps] = useState<Employee[]>([]);
  const [team, setTeam] = useState<string[]>([]);
  const [sigs, setSigs] = useState<Record<string, { png: string; at: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [points, setPoints] = useState<{ key: string; items: Point[] } | null>(null);
  const clientId = useRef(uid());
  const startedAt = useRef(new Date().toISOString());

  // vanuit een werkbon: ?afspraak=<id> -> werf van die afspraak (ook zonder project, bv. interventie)
  const fromEvent = useRef(new URLSearchParams(location.hash.split('?')[1] || '').get('afspraak'));
  const [empsLoaded, setEmpsLoaded] = useState(false);
  useEffect(() => { getChecklist().then(setChecklist).catch((e) => setError((e as Error).message)); listEmployees().then(setEmps).catch(() => {}).finally(() => setEmpsLoaded(true)); }, []);

  const questions: Question[] = useMemo(() => (checklist ? checklist.questions.filter((q) => q.active && blocks.includes(q.block)) : []), [checklist, blocks]);
  const ev = evaluate(questions, answers);
  const teamEmps = emps.filter((e) => team.includes(e.id));

  const pickProject = (p: LmraProject) => {
    setProject(p);
    setPoints(null);
    if (p.projectId) getProjectPoints(p.projectId).then((r) => { const items = [...r.points.filter((x) => x.status === 'open'), ...r.otherProjects]; if (r.customerKey && items.length) setPoints({ key: r.customerKey, items }); }).catch(() => {});
    setBlocks(p.blocks.length ? p.blocks : ['algemeen']);
    // ploeg voorstellen: wie aangemeld is + wie voor deze uitvoering ingepland staat
    const me = matchEmployee(emps, user?.name);
    const planned = (p.users || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    setTeam([...new Set([me, ...emps.filter((e) => planned.includes(e.name.toLowerCase())).map((e) => e.id)].filter(Boolean))]);
    setStep(1); window.scrollTo(0, 0);
  };
  useEffect(() => {
    const id = fromEvent.current;
    if (!id || !checklist || !empsLoaded || project) return;
    fromEvent.current = null;
    lmraForEvent(id).then((p) => pickProject({ ...p, eventId: id })).catch((e) => setError((e as Error).message));
  }, [checklist, empsLoaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = () => {
    setError(null);
    if (step === 1) {
      if (ev.open.length) { setError(`Beantwoord nog: ${ev.open.map((q) => q.id).join(', ')}`); document.getElementById(`q-${ev.open[0].id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
      if (ev.missing.length) { setError(`Vul de maatregel in bij: ${ev.missing.map((q) => q.id).join(', ')}`); document.getElementById(`q-${ev.missing[0].id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    }
    if (step === 2 && !team.length) { setError('Duid aan wie er op de werf is.'); return; }
    if (step === 3) { const miss = teamEmps.filter((e) => !sigs[e.name]); if (miss.length) { setError(`Handtekening ontbreekt van: ${miss.map((e) => e.name).join(', ')}`); return; } }
    setStep(step + 1); window.scrollTo(0, 0);
  };
  const submit = async () => {
    if (!project || !checklist) return;
    setBusy(true); setError(null);
    const body = {
      clientId: clientId.current, projectId: project.projectId, eventId: project.eventId || null, blocks, answers, performedAt: startedAt.current,
      team: teamEmps.map((e) => ({ id: e.id, name: e.name })),
      signatures: teamEmps.map((e) => ({ name: e.name, png: sigs[e.name].png, at: sigs[e.name].at })),
      photos,
    };
    try {
      const r = await sendOrQueue<{ id: number; result: Result }>(clientId.current, '/api/werk/lmra', body, `Risicoanalyse ${project.customer}`);
      if (project.eventId) navigate(`/werkbonnen/afspraak/${encodeURIComponent(project.eventId)}`, true);
      else navigate(`/werf?${r ? `ok=${r.result}` : 'wacht=1'}&klant=${encodeURIComponent(project.customer)}`, true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };

  if (!checklist) return <Page title="Risicoanalyse" backTo="/werf">{error ? <ErrorBox error={error} /> : <Spinner />}</Page>;
  return (
    <Page title="Risicoanalyse" sub={project ? `${project.customer} · ${STEPS[step]}` : STEPS[step]} backTo="/werf">
      <div className="steps">{STEPS.map((s, i) => <span key={s} className={i <= step ? 'on' : ''} />)}</div>
      {step === 0 ? <ProjectStep onPick={pickProject} /> : null}

      {step >= 1 && points ? (
        <Notice tone="warn">
          📌 <b>{points.items.length} openstaand{points.items.length === 1 ? ' punt' : 'e punten'} bij deze klant</b>
          <ul style={{ margin: '6px 0 6px 18px', padding: 0 }}>{points.items.map((x) => <li key={x.id}>{x.text}{x.material ? ` (mee te nemen: ${x.material})` : ''}</li>)}</ul>
          <button className="linkbtn" onClick={() => navigate(customerPath(points.key))}>Bekijken en afvinken (na de risicoanalyse)</button>
        </Notice>
      ) : null}
      {step === 1 && project ? (
        <>
          <div className="chips" style={{ marginBottom: 10 }}>
            {checklist.blocks.map((b) => (
              <button key={b.key} className={`chip ${blocks.includes(b.key) ? 'on' : ''}`} disabled={b.always}
                onClick={() => setBlocks(blocks.includes(b.key) ? blocks.filter((k) => k !== b.key) : [...blocks, b.key])}>{b.label}</button>
            ))}
          </div>
          {checklist.blocks.filter((b) => blocks.includes(b.key)).map((b) => (
            <div key={b.key} className="section">
              <div className="section-title">{b.label}</div>
              {questions.filter((q) => q.block === b.key).map((q) => (
                <QuestionCard key={q.id} q={q} a={answers[q.id] || {}} onChange={(a) => setAnswers({ ...answers, [q.id]: a })}
                  photos={photos.filter((p) => p.questionId === q.id).length}
                  onPhoto={async (bl) => { const d = await Promise.all(bl.map(blobToDataUrl)); setPhotos([...photos, ...d.map((data) => ({ questionId: q.id, data }))].slice(0, 8)); }} />
              ))}
            </div>
          ))}
        </>
      ) : null}

      {step === 2 ? (
        <div className="section">
          <div className="section-title">Wie is er op de werf?</div>
          {emps.map((e) => (
            <label key={e.id} className="check"><input type="checkbox" checked={team.includes(e.id)} onChange={(ev2) => setTeam(ev2.target.checked ? [...team, e.id] : team.filter((x) => x !== e.id))} /> {e.name}</label>
          ))}
        </div>
      ) : null}

      {step === 3 ? (
        <>
          <p className="muted">Iedereen tekent: "Ik heb de risico's op deze werf mee overlopen."</p>
          {teamEmps.map((e) => (
            <div key={e.id} className="field"><span className="field-label">{e.name}</span>
              <SignaturePad value={sigs[e.name]?.png || null} onChange={(png) => { const n = { ...sigs }; if (png) n[e.name] = { png, at: new Date().toISOString() }; else delete n[e.name]; setSigs(n); }} />
            </div>
          ))}
        </>
      ) : null}

      {step === 4 && project ? (
        <>
          <div className={`result-box result-${ev.result}`}>{RESULT[ev.result].icon} {RESULT[ev.result].label}</div>
          {ev.result === 'stop' ? <Notice tone="warn">Niet starten. Verwittig je verantwoordelijke; kantoor ziet deze STOP meteen in de cockpit na het versturen.</Notice> : null}
          <div className="card"><div className="card-title">{project.customer}</div><div className="card-meta"><span>{project.title}</span></div>
            <div className="card-meta"><span>Ploeg: {teamEmps.map((e) => e.name).join(', ')}</span></div>
            {questions.filter((q) => answers[q.id]?.answer === 'nee').map((q) => (
              <div key={q.id} className="small" style={{ marginTop: 6 }}><b>{q.id}</b> {q.text}<br /><span className="muted">{q.stop && !answers[q.id].resolved ? 'NIET OPGELOST' : 'Maatregel'}: {answers[q.id].measure || '—'}</span></div>
            ))}
            {photos.length ? <div className="muted small" style={{ marginTop: 6 }}>{photos.length} foto('s)</div> : null}
          </div>
          <p className="muted small">Wordt bewaard bij het project, als PDF in het projectdossier en als notitie bij de deal in Teamleader. Geen bereik? Dan wordt het verstuurd zodra er verbinding is.</p>
        </>
      ) : null}

      <ErrorBox error={error} />
      {step > 0 ? (
        <div className="actions" style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <Button variant="ghost" onClick={() => { setError(null); setStep(step - 1); window.scrollTo(0, 0); }} disabled={busy}>Terug</Button>
          {step < 4 ? <Button onClick={next} className="btn-block">Verder</Button> : <Button busy={busy} onClick={() => void submit()} className="btn-block">Versturen</Button>}
        </div>
      ) : null}
    </Page>
  );
}

export function ProjectStep({ onPick }: { onPick: (p: LmraProject) => void }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<{ mine: LmraProject[]; others: LmraProject[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    const n = ++seq.current; setItems(null);
    const h = setTimeout(() => { findProjects(q.trim().length >= 2 ? q.trim() : '').then((r) => { if (n === seq.current) { setItems(r); setError(null); } }).catch((e) => setError((e as Error).message)); }, q ? 350 : 0);
    return () => clearTimeout(h);
  }, [q]);
  return (
    <>
      <Input type="search" placeholder="Zoek klant of project…" value={q} onChange={(e) => setQ(e.target.value)} />
      <ErrorBox error={error} />
      {!items && !error ? <Spinner /> : null}
      {items && q.trim().length >= 2 ? (
        <>
          <div className="section-title">Zoekresultaten</div>
          {items.others.length ? items.others.map((p) => <ProjectRow key={p.projectId} p={p} onPick={onPick} />) : <div className="empty">Niets gevonden.</div>}
        </>
      ) : items ? (
        <>
          <div className="section-title">Mijn werven</div>
          {items.mine.length ? items.mine.map((p) => <ProjectRow key={p.projectId} p={p} onPick={onPick} />) : <div className="empty">Je staat gisteren, vandaag of morgen niet ingepland. Kies hieronder een andere werf of zoek de klant.</div>}
          {items.others.length ? (
            <>
              <div className="section-title" style={{ marginTop: 14 }}>Andere werven rond vandaag</div>
              {items.others.map((p) => <ProjectRow key={p.projectId} p={p} onPick={onPick} />)}
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function ProjectRow({ p, onPick }: { p: LmraProject; onPick: (p: LmraProject) => void }) {
  return (
    <button className="result" style={{ width: '100%' }} onClick={() => onPick(p)}>
      <b>{p.customer}</b>
      <span className="muted small">{[p.title, p.installDate ? `📅 ${fmtDate(p.installDate)}${p.start ? ` ${p.start}` : ''}` : '', p.users ? `👷 ${p.users}` : ''].filter(Boolean).join(' · ')}</span>
    </button>
  );
}

function QuestionCard({ q, a, onChange, photos, onPhoto }: { q: Question; a: Answer; onChange: (a: Answer) => void; photos: number; onPhoto: (b: Blob[]) => void }) {
  const cls = a.answer === 'nee' ? (q.stop && !a.resolved ? 'q-stopnee' : 'q-nee') : '';
  return (
    <div id={`q-${q.id}`} className={`q ${cls}`}>
      <div className="q-head"><span className="q-id">{q.id}</span><span>{q.text}{q.stop ? <span className="q-stop">STOP</span> : null}</span></div>
      <div className="yn">
        {(['ja', 'nee', 'nvt'] as const).map((v) => (
          <button key={v} type="button" className={a.answer === v ? `on-${v}` : ''} onClick={() => onChange({ ...a, answer: v })}>{v === 'nvt' ? 'n.v.t.' : v === 'ja' ? 'Ja' : 'Nee'}</button>
        ))}
      </div>
      {a.answer === 'nee' ? (
        <div style={{ marginTop: 10 }}>
          {q.stop ? (
            <div className="chips" style={{ marginBottom: 8 }}>
              <button type="button" className={`chip ${a.resolved ? 'on' : ''}`} onClick={() => onChange({ ...a, resolved: true })}>Opgelost met maatregel</button>
              <button type="button" className={`chip ${a.resolved === false || a.resolved === undefined ? 'on' : ''}`} onClick={() => onChange({ ...a, resolved: false })}>Niet opgelost → STOP</button>
            </div>
          ) : null}
          <TextArea rows={2} placeholder={q.stop && !a.resolved ? 'Wat is het probleem? (optioneel)' : 'Welke maatregel nemen jullie? *'} value={a.measure || ''} onChange={(e) => onChange({ ...a, measure: e.target.value })} />
          <div style={{ marginTop: 6 }}>{photos ? <span className="muted small">{photos} foto('s) · </span> : null}<PhotoPicker label="Foto" onPick={onPhoto} /></div>
        </div>
      ) : null}
    </div>
  );
}
