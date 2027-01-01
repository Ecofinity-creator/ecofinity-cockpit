import { Season } from './core/season';
import { useEffect, useState, type FormEvent } from 'react';
import { AuthProvider, useAuth, type LoginResult } from './core/auth';
import { apiBase } from './core/config';
import { Link, match, navigate, usePath } from './core/router';
import { Button, Card, Empty, ErrorBox, Field, Input, Page, Row, Spinner } from './core/ui';
import { QrScanner } from './core/QrScanner';
import { machineIdFromScan, manualIdFromScan, manualPath } from './modules/handleidingen/api';
import { processQueue, queued, removeQueued, retryQueued, startQueueWorker, subscribeQueue, type QueuedPhoto } from './core/photos';
import { startOutboxWorker } from './core/outbox';
import { api } from './core/api';
import { fmtDate, fmtDateTime } from './core/format';
import { visibleModules } from './modules';
import type { AppModule } from './modules/types';
import type { Repair } from './modules/herstellingen/api';
import { NextAppointment } from './modules/werkbonnen/NextAppointment';
import { scanReturn } from './modules/retours/api';

export default function App() {
  return <AuthProvider><Shell /></AuthProvider>;
}

function Shell() {
  const { user, loading } = useAuth();
  const path = usePath();
  useEffect(() => { if (user) { startQueueWorker(); startOutboxWorker(); } }, [user]);
  if (loading) return <div className="splash"><img src="./icon-192.png" alt="" /><Spinner /></div>;
  if (!user) return <Login />;
  const modules = visibleModules(user.role);
  let content: React.ReactNode = null;
  if (path === '/') content = <Home modules={modules} />;
  else if (path === '/scan') content = <Scan />;
  else if (path === '/wachtrij') content = <QueuePage />;
  else if (path === '/delen') content = <ShareApp />;
  else if (match('/project/:id', path)) content = <ProjectPage id={(match('/project/:id', path) as Record<string, string>).id} />;
  else {
    for (const m of modules) for (const r of m.routes) {
      const p = match(r.path, path);
      if (p && !content) content = r.render(p);
    }
  }
  if (!content) content = <Page title="Niet gevonden" backTo="/"><Empty>Deze pagina bestaat niet (meer). <Link to="/">Naar het begin</Link></Empty></Page>;
  return (
    <>
      <QueueBar />
      {content}
      <nav className="tabbar">
        <Link to="/" className={path === '/' ? 'on' : ''}><span>🏠</span><b className="tab-label">Start</b></Link>
        {modules.slice(0, 4).map((m) => <Link key={m.id} to={m.home} className={path.startsWith(m.home) ? 'on' : ''}><span>{m.icon}</span><b className="tab-label">{m.short || m.label}</b></Link>)}
        <Link to="/scan" className={path === '/scan' ? 'on' : ''}><span>⌗</span><b className="tab-label">Scan</b></Link>
      </nav>
    </>
  );
}

function Login() {
  const { login, loginMfa, complete, error: meError, microsoftError } = useAuth();
  const [email, setEmail] = useState(''); const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<LoginResult | null>(null); // tweede stap (code of app koppelen)
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState<LoginResult | null>(null); // herstelcodes tonen vóór de app opent
  const [msOn, setMsOn] = useState(false);
  useEffect(() => { api<{ microsoft?: boolean }>('/api/auth/status').then((s) => setMsOn(!!s.microsoft)).catch(() => {}); }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const r = await login(email.trim(), pw);
      if (r.mfaRequired || r.mfaSetup) { setStep(r); setCode(''); setBusy(false); }
    } catch (err) { setError((err as Error).message); setBusy(false); }
  };
  const submitCode = async (e: FormEvent) => {
    e.preventDefault(); if (!step?.ticket) return; setBusy(true); setError(null);
    try {
      const r = await loginMfa(step.ticket, code.trim());
      if (r.recoveryCodes?.length) { setRecovery(r); setBusy(false); } else complete(r);
    } catch (err) {
      const msg = (err as Error).message; setError(msg); setBusy(false);
      if (/opnieuw aan/.test(msg)) setStep(null);
    }
  };
  const microsoft = () => {
    location.href = `${apiBase()}/api/auth/microsoft/start?return=${encodeURIComponent(location.origin + location.pathname)}`;
  };

  if (recovery) return (
    <div className="login">
      <h1>Bewaar je herstelcodes</h1>
      <p className="muted">Gsm kwijt? Dan meld je je aan met een van deze codes (elke code werkt één keer). Je ziet ze maar één keer.</p>
      <div className="recovery-codes">{recovery.recoveryCodes!.map((c) => <code key={c}>{c}</code>)}</div>
      <Button className="btn-block" onClick={() => complete(recovery)}>Ik heb ze bewaard — verder</Button>
    </div>
  );
  if (step) return (
    <div className="login">
      <h1>{step.mfaSetup ? 'Authenticator-app koppelen' : 'Code invullen'}</h1>
      <p className="muted">{step.mfaSetup
        ? 'Tweestapsverificatie is verplicht. Installeer Microsoft Authenticator of Google Authenticator, scan de QR-code (of tik de sleutel over) en vul de code van 6 cijfers in.'
        : 'Open je authenticator-app en vul de code van 6 cijfers in. Gsm kwijt? Vul een herstelcode in.'}</p>
      {step.mfaSetup && <>
        <img src={step.qr} alt="QR-code" width={200} height={200} style={{ alignSelf: 'center', imageRendering: 'pixelated' }} />
        <p className="muted small" style={{ wordBreak: 'break-all', textAlign: 'center' }}>Sleutel: <code>{step.secret}</code></p>
        {step.otpauthUrl && <a className="btn btn-light btn-block" href={step.otpauthUrl}>Openen in authenticator-app (op deze gsm)</a>}
      </>}
      <form onSubmit={submitCode} className="form">
        <Field label="Code"><Input inputMode="numeric" autoComplete="one-time-code" maxLength={12} value={code} onChange={(e) => setCode(e.target.value)} required autoFocus /></Field>
        <ErrorBox error={error} />
        <Button busy={busy} type="submit" className="btn-block">Bevestigen</Button>
      </form>
      <Button variant="ghost" onClick={() => { setStep(null); setError(null); }}>Terug</Button>
    </div>
  );
  return (
    <div className="login">
      <div className="login-mark"><img className="login-logo" src="./icon-512.png" alt="Ecofinity" /><Season size={56} /></div>
      <h1>Aanmelden</h1>
      <p className="muted">Met je account van de Ecofinity-cockpit.</p>
      {msOn && <>
        <Button className="btn-block" onClick={microsoft}>
          <svg width="16" height="16" viewBox="0 0 21 21" aria-hidden="true" style={{ marginRight: 8, verticalAlign: '-2px' }}><rect x="1" y="1" width="9" height="9" fill="#f25022" /><rect x="11" y="1" width="9" height="9" fill="#7fba00" /><rect x="1" y="11" width="9" height="9" fill="#00a4ef" /><rect x="11" y="11" width="9" height="9" fill="#ffb900" /></svg>
          Aanmelden met Microsoft</Button>
        <ErrorBox error={microsoftError} />
        <p className="muted small" style={{ textAlign: 'center' }}>of met je wachtwoord</p>
      </>}
      <form onSubmit={submit} className="form">
        <Field label="E-mail"><Input type="email" inputMode="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
        <Field label="Wachtwoord"><Input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} required /></Field>
        <ErrorBox error={error || meError || (!msOn ? microsoftError : null)} />
        <Button busy={busy} type="submit" className="btn-block">Aanmelden</Button>
      </form>
      <p className="muted small">De eerste keer kan het tot een minuut duren als de server nog moet opstarten.</p>
    </div>
  );
}

function Home({ modules }: { modules: AppModule[] }) {
  const { user, logout } = useAuth();
  const [badges, setBadges] = useState<Record<string, { count: number; tone: string } | null>>({});
  useEffect(() => {
    modules.forEach((m) => { if (m.badge) m.badge().then((b) => setBadges((x) => ({ ...x, [m.id]: b }))).catch(() => {}); });
  }, [modules]);
  const hour = new Date().getHours();
  return (
    <Page title={`${hour < 12 ? 'Goeiemorgen' : hour < 18 ? 'Goeiemiddag' : 'Goeienavond'}${user ? `, ${user.name.split(' ')[0]}` : ''}`} lead={<Season />} actions={<button className="linkbtn" onClick={() => { if (confirm('Afmelden?')) void logout(); }}>Afmelden</button>}>
      <NextAppointment />
      <div className="tiles">
        {modules.map((m) => (
          <button key={m.id} className="tile" onClick={() => navigate(m.home)}>
            <span className="tile-icon">{m.icon}</span>
            <span className="tile-label">{m.label}</span>
            <span className="tile-desc">{m.description}</span>
            {badges[m.id] ? <span className={`tile-badge ${badges[m.id]!.tone}`}>{badges[m.id]!.count}</span> : null}
          </button>
        ))}
        <button className="tile" onClick={() => navigate('/scan')}>
          <span className="tile-icon">⌗</span><span className="tile-label">Label scannen</span><span className="tile-desc">QR- of barcode op een herstel- of retouretiket, materiaalfiche of toestel</span>
        </button>
        <button className="tile" onClick={() => navigate('/delen')}>
          <span className="tile-icon">📲</span><span className="tile-label">App delen</span><span className="tile-desc">QR-code om de app op een andere gsm te zetten</span>
        </button>
      </div>
      <InstallHint />
    </Page>
  );
}

/** Tip om de app op het beginscherm te zetten (enkel als ze nog in de browser draait). */
function InstallHint() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone;
  if (standalone) return null;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  return <div className="hint">📲 <b>Tip:</b> zet de app op je beginscherm — {ios ? 'tik in Safari op Delen (□↑) → "Zet op beginscherm".' : 'open het menu (⋮) van je browser → "App installeren" of "Toevoegen aan startscherm".'}</div>;
}

/** Adres van de app zelf (zonder #/pad), bv. https://…/ecofinity-cockpit/app/ */
function appUrl(): string { return location.origin + location.pathname.replace(/[^/]*$/, ''); }

/** QR-code tonen zodat een collega de app op zijn gsm kan zetten (zelfde code als in de cockpit). */
function ShareApp() {
  const url = appUrl();
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api<{ svg: string }>(`/api/app/qr?url=${encodeURIComponent(url)}`).then((d) => setSvg(d.svg)).catch((e) => setError((e as Error).message));
  }, [url]);
  const share = async () => {
    try { await navigator.share({ title: 'Ecofinity-app', text: 'Zet de Ecofinity-app op je gsm en meld aan met je cockpit-account.', url }); } catch { /* geannuleerd */ }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setError('Kopiëren lukte niet; houd de link hieronder ingedrukt.'); }
  };
  return (
    <Page title="App delen" backTo="/">
      <p className="muted" style={{ textAlign: 'center' }}>Laat je collega deze code scannen met de camera van zijn gsm.</p>
      <div className="qr-box">
        {/* SVG komt van onze eigen backend (qrcode-bibliotheek), niet van een gebruiker */}
        {svg ? <div className="qr-svg" dangerouslySetInnerHTML={{ __html: svg }} /> : error ? null : <Spinner text="QR-code maken…" />}
      </div>
      <ErrorBox error={error} />
      <p className="small" style={{ textAlign: 'center', wordBreak: 'break-all' }}><a href={url}>{url}</a></p>
      <div className="form">
        {typeof navigator.share === 'function' ? <Button className="btn-block" onClick={() => void share()}>Link delen (WhatsApp, mail…)</Button> : null}
        <Button variant="ghost" className="btn-block" onClick={() => void copy()}>{copied ? '✓ Gekopieerd' : 'Link kopiëren'}</Button>
      </div>
      <div className="hint">
        <b>Installeren op de andere gsm</b><br />
        1. Scan de code en open de link.<br />
        2. Meld aan met je cockpit-account.<br />
        3. iPhone: in Safari op <b>Delen</b> (□↑) → <b>Zet op beginscherm</b>.<br />
        Android: menu (⋮) → <b>App installeren</b> of <b>Toevoegen aan startscherm</b>.
      </div>
    </Page>
  );
}

function Scan() {
  const [manual, setManual] = useState('');
  const [state, setState] = useState<{ busy?: boolean; error?: string; text?: string }>({});
  const [key, setKey] = useState(0);
  const lookup = async (raw: string) => {
    const manualId = manualIdFromScan(raw.trim());
    if (manualId) { navigate(manualPath(manualId), true); return; }
    const machineId = machineIdFromScan(raw.trim());
    if (machineId) { navigate(`/machine/${machineId}`, true); return; }
    const pm = /#\/project\/([A-Za-z0-9-]{1,64})/.exec(raw.trim());
    if (pm) { navigate(`/project/${pm[1]}`, true); return; }
    const text = raw.trim().toUpperCase();
    setState({ busy: true, text });
    if (!/^HST-\d{4}-\d+$/.test(text)) {
      // retouretiket: onze referentie (RET-…) of het retournummer van de leverancier (barcode)
      try { const ret = await scanReturn(raw.trim()); navigate(`/retours/${ret.id}`, true); return; } catch { /* geen retour */ }
      setState({ error: `"${raw}" is geen herstel- of retouretiket (HST-…/RET-…), materiaalfiche of QR-code van een toestel.`, text }); return;
    }
    try {
      const list = await api<Repair[]>(`/api/herstel/repairs?status=all&q=${encodeURIComponent(text)}`);
      const hit = list.find((r) => r.ref.toUpperCase() === text);
      if (hit) navigate(`/herstellingen/${hit.id}`, true); else setState({ error: `Herstelling ${text} niet gevonden.`, text });
    } catch (e) { setState({ error: (e as Error).message, text }); }
  };
  return (
    <Page title="Label scannen" backTo="/">
      {state.error || state.busy ? null : <QrScanner key={key} onResult={(t) => void lookup(t)} />}
      {state.busy ? <Spinner text={`${state.text} opzoeken…`} /> : null}
      {state.error ? <><ErrorBox error={state.error} /><Button variant="ghost" className="btn-block" onClick={() => { setState({}); setKey(key + 1); }}>Opnieuw scannen</Button></> : null}
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (manual.trim()) void lookup(manual); }}>
        <Field label="Of typ de referentie"><Input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="HST-2026-0001 of RET-2026-0001" autoCapitalize="characters" /></Field>
        <Button type="submit" variant="ghost" className="btn-block">Zoeken</Button>
      </form>
    </Page>
  );
}

/** Balk bovenaan zolang er foto's wachten om geüpload te worden. */
function QueueBar() {
  const [items, setItems] = useState<QueuedPhoto[]>([]); const [busy, setBusy] = useState(false);
  useEffect(() => subscribeQueue((i, b) => { setItems(i); setBusy(b); }), []);
  if (!items.length) return null;
  const failed = items.filter((x) => x.error).length;
  return <Link to="/wachtrij" className={`queuebar ${failed ? 'err' : ''}`}>{failed ? `⚠ ${failed} foto('s) niet opgeslagen` : busy ? `⬆ ${items.length} foto('s) uploaden…` : `⏳ ${items.length} foto('s) wachten op netwerk`} ›</Link>;
}

function QueuePage() {
  const [items, setItems] = useState<QueuedPhoto[] | null>(null);
  useEffect(() => subscribeQueue((i) => setItems(i)), []);
  useEffect(() => { void queued().then(setItems); }, []);
  return (
    <Page title="Wachtrij foto's" backTo="/">
      {!items ? <Spinner /> : !items.length ? <Empty>Alle foto's zijn opgeslagen. ✓</Empty> : null}
      {(items || []).map((q) => (
        <div key={q.id} className="card">
          <div className="card-top"><b>{q.label}</b><span className="muted small">{fmtDateTime(new Date(q.createdAt).toISOString())}</span></div>
          {q.error ? <div className="field-hint err">{q.error}</div> : <div className="muted small">Wacht op netwerk ({q.tries} pogingen)</div>}
          <div className="actions">
            <Button variant="ghost" onClick={() => void retryQueued(q.id)}>Opnieuw proberen</Button>
            <Button variant="danger" onClick={() => { if (confirm('Deze foto definitief weggooien?')) void removeQueued(q.id); }}>Weggooien</Button>
          </div>
        </div>
      ))}
      {items && items.length ? <Button className="btn-block" onClick={() => void processQueue()}>Alles nu uploaden</Button> : null}
    </Page>
  );
}

interface WorkItem { quantity: number | null; unit: string | null; description: string; details: string | null }
interface Fiche { projectId: string; customer: string; city: string | null; type: string | null; priority: number | null; dealRef: string | null; phase: string | null; closed: boolean; installDate: string | null; installStart: string | null;
  work?: { quotation: string | null; groups: { section: string | null; items: WorkItem[] }[] } | null;
  stock?: { name: string; quantity: number; inStock: boolean }[];
  docs?: { error?: string; folders: { name: string; files: { id: string; name: string; size: number; mimeType: string | null }[] }[] } }

/** Bestand uit de werfmappen openen (tijdelijke downloadlink van SharePoint). */
async function openWerfDoc(projectId: string, itemId: string) {
  const w = window.open('', '_blank'); // meteen openen, anders blokkeert de browser het venster
  try {
    const r = await api<{ url: string }>(`/api/materiaalfiche/${encodeURIComponent(projectId)}/docs/${encodeURIComponent(itemId)}`);
    if (w) w.location.href = r.url; else window.location.href = r.url;
  } catch (e) { if (w) w.close(); alert((e as Error).message); }
}

/** Project van een gescande materiaalfiche: voor welke klant is dit materiaal, en wanneer gaat het weg? */
function ProjectPage({ id }: { id: string }) {
  const [f, setF] = useState<Fiche | null>(null); const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<Fiche>(`/api/materiaalfiche/${encodeURIComponent(id)}?lines=1&docs=1`).then(setF).catch((e) => setError((e as Error).message)); }, [id]);
  return (
    <Page title="Materiaal" backTo="/scan">
      {error ? <ErrorBox error={error} /> : !f ? <Spinner /> : (
        <Card>
          <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1.2 }}>{f.customer}</div>
          {f.city ? <div style={{ fontSize: 17, fontWeight: 600, color: '#555' }}>{f.city}</div> : null}
          {f.type ? <div style={{ marginTop: 8 }}>{f.type}</div> : null}
          <div style={{ marginTop: 10 }}>
            <Row k="Fase">{f.closed ? 'Afgewerkt' : f.phase || '—'}</Row>
            <Row k="Uitvoering">{f.installDate ? `${fmtDate(f.installDate)}${f.installStart ? ` om ${f.installStart}` : ''}` : 'nog niet gepland'}</Row>
            <Row k="Bestelprioriteit">{f.priority == null ? '—' : `#${String(f.priority).padStart(3, '0')}`}</Row>
            {f.dealRef ? <Row k="Deal">{f.dealRef}</Row> : null}
          </div>
        </Card>
      )}
      {f && f.docs && f.docs.folders.some((d) => d.files.length) ? (
        <Card>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Werfdocumenten</div>
          {f.docs.folders.filter((d) => d.files.length).map((d) => (
            <div key={d.name} style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: '#6BA82E', textTransform: 'uppercase', letterSpacing: 0.5, margin: '6px 0 4px' }}>{d.name.replace(/^\d+\s*/, '')}</div>
              {d.files.map((file) => (
                <button key={file.id} type="button" onClick={() => openWerfDoc(id, file.id)}
                  style={{ display: 'flex', width: '100%', gap: 8, padding: '9px 0', border: 0, borderTop: '1px solid #eee', background: 'none', textAlign: 'left', font: 'inherit', cursor: 'pointer' }}>
                  <span>{/pdf/i.test(file.mimeType || file.name) ? '📄' : /image|video/i.test(file.mimeType || '') ? '🖼️' : '📎'}</span>
                  <span style={{ flex: 1, color: '#1d5fa8' }}>{file.name}</span>
                </button>
              ))}
            </div>
          ))}
        </Card>
      ) : null}
      {f && f.stock && f.stock.length ? (
        <Card>
          <div style={{ fontWeight: 700, marginBottom: 4, color: '#C46A0C' }}>📦 Ook uit voorraad (magazijn)</div>
          <div style={{ fontSize: 13, color: '#666', marginBottom: 6 }}>Voor deze klant gereserveerd in het magazijn: mee klaarzetten.</div>
          {f.stock.map((x, i) => (
            <div key={i} style={{ display: 'flex', gap: 10, padding: '6px 0', borderTop: '1px solid #eee' }}>
              <div style={{ minWidth: 48, fontWeight: 700, textAlign: 'right' }}>{String(x.quantity).replace('.', ',')}×</div>
              <div style={{ flex: 1 }}>{x.name}{x.inStock ? null : <span style={{ color: '#C46A0C' }}> (nog onderweg)</span>}</div>
            </div>
          ))}
        </Card>
      ) : null}
      {f ? (
        <Card>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Mee naar de werf</div>
          {!f.work || !f.work.groups.length ? <div style={{ color: '#666' }}>Geen materiaal gevonden op de aanvaarde offerte in Teamleader.</div> : (
            <>
              {f.work.quotation ? <div style={{ fontSize: 13, color: "#666", marginBottom: 8 }}>Materiaal volgens de aanvaarde offerte: {f.work.quotation}</div> : null}
              {f.work.groups.map((g, gi) => (
                <div key={gi} style={{ marginBottom: 10 }}>
                  {g.section ? <div style={{ fontSize: 13, fontWeight: 700, color: '#6BA82E', textTransform: 'uppercase', letterSpacing: 0.5, margin: '6px 0 4px' }}>{g.section}</div> : null}
                  {g.items.map((it, i) => (
                    <div key={i} style={{ display: 'flex', gap: 10, padding: '6px 0', borderTop: '1px solid #eee' }}>
                      <div style={{ minWidth: 48, fontWeight: 700, textAlign: 'right' }}>{it.quantity == null ? '' : `${String(it.quantity).replace('.', ',')}${it.unit ? ` ${it.unit}` : '×'}`}</div>
                      <div style={{ flex: 1 }}>
                        <div>{it.description}</div>
                        {it.details ? <details style={{ fontSize: 13, color: '#555' }}><summary>details</summary><div style={{ whiteSpace: 'pre-wrap' }}>{it.details}</div></details> : null}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </>
          )}
        </Card>
      ) : null}
    </Page>
  );
}
