/**
 * Afwezigheidsmelding (Outlook "automatische antwoorden") bij verlof uit Teamleader.
 *
 * Voor elke actieve Teamleader-gebruiker:
 *   goedgekeurd verlof (users.listDaysOff, via AgendaService) -> aaneengesloten periode
 *   -> Microsoft Graph PATCH /users/{mail}/mailboxSettings (status "scheduled", intern + extern).
 * Outlook zet de melding zelf aan en uit op de ingestelde tijden.
 *
 * Regels:
 *  - enkel goedgekeurd verlof; korte afwezigheid (< minHours op één dag) krijgt geen melding;
 *  - verlof dat enkel door een weekend gescheiden is, wordt één periode;
 *  - een melding die iemand zelf in Outlook instelde, wordt nooit overschreven;
 *  - verlof geannuleerd -> de melding die de cockpit zette, wordt uitgezet;
 *  - geen reden van het verlof in de tekst.
 * Nodig in Entra: applicatierecht MailboxSettings.ReadWrite (met beheerderstoestemming).
 */
const crypto = require('crypto');
const { brusselsToUtc } = require('./appointmentService');
const Sig = require('../mail/mailSignature');
const T = require('../mail/mailTemplates');

const SETTINGS_KEY = 'ooo_settings';
const STATE_KEY = 'ooo_state';
const STATUS_KEY = 'ooo_status';
const RUN_EVERY_MS = 60 * 60 * 1000;
const HORIZON_DAYS = 45;
const BACK_TIME = '06:00'; // melding stopt om 6 u op de eerste werkdag na het verlof

const DEFAULT_TEXT = 'Beste,\n\nBedankt voor uw bericht. Ik ben met verlof tot en met {tot} en lees mijn mails in tussentijd niet. Vanaf {terug} ben ik terug bereikbaar.';
const DEFAULT_SETTINGS = { enabled: true, text: DEFAULT_TEXT, minHours: 6 };
const FIELDS = ['naam', 'tot', 'terug'];
const DAYS = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];

const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const isWeekend = (date) => [0, 6].includes(weekday(date));
const fmt = (date) => date.split('-').reverse().join('/');
const minutes = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + m; };
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Paaszondag (anonieme Gregoriaanse berekening). */
function easter(y) {
  const a = y % 19; const b = Math.floor(y / 100); const c = y % 100; const d = Math.floor(b / 4); const e = b % 4;
  const f = Math.floor((b + 8) / 25); const g = Math.floor((b - f + 1) / 3); const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4); const k = c % 4; const l = (32 + 2 * e + 2 * i - h - k) % 7; const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
/** Wettelijke feestdagen in België. */
function isHoliday(date) {
  const y = Number(date.slice(0, 4)); const md = date.slice(5);
  if (['01-01', '05-01', '07-21', '08-15', '11-01', '11-11', '12-25'].includes(md)) return true;
  const e = easter(y);
  return [addDays(e, 1), addDays(e, 39), addDays(e, 50)].includes(date); // paasmaandag, O.L.H.-Hemelvaart, pinkstermaandag
}
/** Eerste werkdag (ma–vr, geen feestdag) na een datum. */
function nextWorkday(date) {
  let d = addDays(date, 1);
  while (isWeekend(d) || isHoliday(d)) d = addDays(d, 1);
  return d;
}

/** Verlofblokken -> aaneengesloten periodes {from, to} (pure functie, getest). */
function leavePeriods(blocks, { minHours = 6 } = {}) {
  const long = (blocks || [])
    .filter((b) => b && b.date && b.status !== 'pending' && b.status !== 'not_approved')
    .filter((b) => b.endDate > b.date || minutes(b.end) - minutes(b.start) >= minHours * 60)
    .map((b) => ({ from: b.date, to: b.endDate || b.date }))
    .sort((a, b) => a.from.localeCompare(b.from));
  const out = [];
  for (const b of long) {
    const last = out[out.length - 1];
    // aansluitend of enkel weekend ertussen -> samenvoegen
    if (last && b.from <= nextWorkday(last.to)) { if (b.to > last.to) last.to = b.to; } else out.push({ ...b });
  }
  return out;
}

/** Verlof + sluitingen -> periodes. Sluitingsdagen gaan uit het persoonlijk verlof; een sluiting is een
 *  eigen periode (type "closure") met de sluitingstekst. (pure functie, getest) */
function periodsWith(blocks, closures, { minHours = 6 } = {}) {
  const inClosure = (d) => (closures || []).some((c) => c.from <= d && d <= c.to);
  const days = [];
  for (const b of blocks || []) {
    if (!b || !b.date) continue;
    const end = b.endDate || b.date;
    if (end === b.date) { if (!inClosure(b.date)) days.push(b); continue; }
    for (let d = b.date; d <= end; d = addDays(d, 1)) {
      if (inClosure(d) || isWeekend(d) || isHoliday(d)) continue; // weekends/feestdagen vult de samenvoeging weer op
      const first = d === b.date; const last = d === end;
      days.push({ ...b, date: d, endDate: d, start: first ? b.start : '00:00', end: last ? b.end : '23:59' });
    }
  }
  const own = leavePeriods(days, { minHours }).map((p) => ({ ...p, type: 'leave' }));
  const cl = (closures || []).map((c) => ({ from: c.from, to: c.to, type: 'closure', closure: c }));
  return [...own, ...cl].sort((a, b) => a.from.localeCompare(b.from));
}

/** De periode waarvoor nu een melding moet staan: de eerste die nog niet voorbij is (binnen de horizon). */
function currentPeriod(periods, now = new Date()) {
  const nowMs = now.getTime();
  const horizon = nowMs + HORIZON_DAYS * 864e5;
  for (let i = 0; i < periods.length; i += 1) {
    const p = periods[i];
    const startMs = Date.parse(brusselsToUtc(p.from, '00:00'));
    const back = nextWorkday(p.to);
    let endMs = Date.parse(brusselsToUtc(back, BACK_TIME));
    // verlof vlak voor een sluiting: stoppen waar de sluiting begint (geen overlap)
    const nx = periods[i + 1];
    if (nx && nx.type === 'closure') endMs = Math.min(endMs, Date.parse(brusselsToUtc(nx.from, '00:00')));
    if (endMs > nowMs && startMs < horizon) return { ...p, back, startMs, endMs, key: `${p.type === 'closure' ? 'S|' : ''}${p.from}|${p.to}` };
  }
  return null;
}

const fill = (text, vals) => String(text || '').replace(/\{(\w+)\}/g, (m, k) => (vals[k] != null ? vals[k] : m));

/** HTML van de melding met de standaardhandtekening (naam = de persoon zelf, logo via URL). */
function replyHtml({ text, person, period, signature, logoUrl }) {
  const vals = { naam: person, van: fmt(period.from || period.to), tot: fmt(period.to), terug: `${DAYS[weekday(period.back)]} ${fmt(period.back)}` };
  const sig = Sig.signatureHtml({ ...Sig.normalizeSignature(signature), name: person }, logoUrl, { notice: false });
  return T.toHtml(fill(text, vals), sig);
}

const utc = (ms) => new Date(ms).toISOString().slice(0, 19);
/** Graph geeft { dateTime, timeZone } terug; wij zetten altijd UTC. */
const graphMs = (x) => (x && x.dateTime ? Date.parse(/z$/i.test(x.dateTime) ? x.dateTime : `${x.dateTime.slice(0, 19)}Z`) : NaN);
const near = (a, b) => Math.abs(a - b) < 2 * 60 * 1000;

/**
 * Wat moet er gebeuren voor één persoon? (pure functie, getest)
 * cur: automaticRepliesSetting uit Outlook; st: wat de cockpit vorige keer zette; want: {startMs, endMs, hash, key} of null.
 * -> { action: 'set'|'disable'|'none', reason, state }
 */
function decide(cur, st, want, now = new Date()) {
  const status = String((cur && cur.status) || 'disabled').toLowerCase();
  const curEnd = graphMs(cur && cur.scheduledEndDateTime);
  const curStart = graphMs(cur && cur.scheduledStartDateTime);
  const ours = !!st && status === 'scheduled' && near(curEnd, st.endMs) && near(curStart, st.startMs);
  const own = !ours && (status === 'alwaysenabled' || (status === 'scheduled' && curEnd > now.getTime()));
  if (want) {
    if (own) return { action: 'none', reason: 'eigen melding actief in Outlook (niet overschreven)', state: null };
    const startMs = st && st.key === want.key && ours ? st.startMs : Math.max(want.startMs, now.getTime());
    const next = { key: want.key, startMs, endMs: want.endMs, hash: want.hash };
    if (ours && st.key === want.key && st.endMs === want.endMs && st.hash === want.hash) return { action: 'none', reason: 'melding staat klaar', state: st };
    return { action: 'set', reason: 'melding ingesteld', state: next };
  }
  if (ours && st.endMs > now.getTime()) return { action: 'disable', reason: 'verlof of sluiting geannuleerd: melding uitgezet', state: null };
  return { action: 'none', reason: own ? 'eigen melding actief in Outlook' : 'geen verlof', state: null };
}

class OutOfOfficeService {
  constructor({ pool, graph, agenda, mailService, publicBaseUrl, closures = null }) {
    this.closures = closures;
    this.pool = pool;
    this.graph = graph;
    this.agenda = agenda;
    this.mailService = mailService;
    this.logoUrl = `${String(publicBaseUrl || '').replace(/\/$/, '')}/logo/ecofinity-logo.png`;
    this._lastRun = 0;
    this._running = false;
  }

  async _get(key, fallback) {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [key]).catch(() => ({ rows: [] }));
    return r.rows[0] ? r.rows[0].value : fallback;
  }

  async _set(key, value) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
  }

  async settings() { return { ...DEFAULT_SETTINGS, ...((await this._get(SETTINGS_KEY, {})) || {}) }; }

  async config() {
    return { settings: await this.settings(), defaultText: DEFAULT_TEXT, fields: FIELDS, status: await this._get(STATUS_KEY, null), configured: !!(this.graph && this.graph.configured) };
  }

  async saveSettings(body = {}) {
    const cur = await this.settings();
    const text = body.text == null ? cur.text : String(body.text).slice(0, 4000);
    if (!text.trim()) throw fail(400, 'Geef een tekst.');
    const minHours = body.minHours == null ? cur.minHours : Math.min(24, Math.max(0, Number(body.minHours) || 0));
    const next = { enabled: typeof body.enabled === 'boolean' ? body.enabled : cur.enabled, text, minHours };
    await this._set(SETTINGS_KEY, next);
    this._lastRun = 0; // bij de volgende ronde meteen toepassen
    return { ok: true, settings: next };
  }

  /** Voorbeeld van de melding (logo als URL, zoals in Outlook). */
  async preview(text) {
    const s = await this.settings();
    const { signature } = await this.mailService.getSettings();
    const to = addDays(new Date().toISOString().slice(0, 10), 7);
    return { html: replyHtml({ text: text || s.text, person: 'Voornaam Naam', period: { to, back: nextWorkday(to) }, signature, logoUrl: this.logoUrl }) };
  }

  /** Eén keer per uur vanuit de achtergrondronde. */
  async runDue() {
    if (this._running || Date.now() - this._lastRun < RUN_EVERY_MS) return null;
    return this.run();
  }

  async run({ now = new Date() } = {}) {
    if (this._running) return null;
    this._running = true;
    this._lastRun = Date.now();
    try {
      const s = await this.settings();
      if (!s.enabled) return this._finish({ error: null, disabled: true, users: [] });
      if (!this.graph || !this.graph.configured) return this._finish({ error: 'De koppeling met Microsoft 365 is nog niet ingesteld.', users: [] });
      const { users } = await this.agenda.lookups();
      const { signature } = await this.mailService.getSettings();
      const today = new Date(now.getTime()).toISOString().slice(0, 10);
      const states = (await this._get(STATE_KEY, {})) || {};
      const closures = this.closures ? await this.closures.active(now) : [];
      const out = [];
      let blocked = null;
      for (const u of users) {
        const row = { id: u.id, name: u.name, email: u.email || null, period: null, result: null };
        out.push(row);
        if (!u.email) { row.result = 'geen e-mailadres in Teamleader'; continue; }
        if (blocked) { row.result = blocked; continue; }
        const mail = encodeURIComponent(u.email);
        try {
          // eslint-disable-next-line no-await-in-loop
          const blocks = await this.agenda._tlLeaves([u.id], addDays(today, -31), addDays(today, HORIZON_DAYS));
          const p = currentPeriod(periodsWith(blocks, closures, { minHours: s.minHours }), now);
          const text = p && p.type === 'closure' ? p.closure.reply : s.text;
          const html = p ? replyHtml({ text, person: u.name, period: p, signature, logoUrl: this.logoUrl }) : null;
          const want = p ? { ...p, hash: crypto.createHash('sha1').update(html).digest('hex') } : null;
          if (p) row.period = { from: p.from, to: p.to, back: p.back, closure: p.type === 'closure' };
          // eslint-disable-next-line no-await-in-loop
          const cur = await this.graph.request('GET', `/users/${mail}/mailboxSettings/automaticRepliesSetting`);
          const d = decide(cur, states[u.email], want, now);
          if (d.action === 'set') {
            // eslint-disable-next-line no-await-in-loop
            await this.graph.request('PATCH', `/users/${mail}/mailboxSettings`, { automaticRepliesSetting: {
              status: 'scheduled', externalAudience: 'all', internalReplyMessage: html, externalReplyMessage: html,
              scheduledStartDateTime: { dateTime: utc(d.state.startMs), timeZone: 'UTC' },
              scheduledEndDateTime: { dateTime: utc(d.state.endMs), timeZone: 'UTC' },
            } });
            console.log(`[afwezig] ${u.name}: melding ${p.from} t/m ${p.to}`);
          } else if (d.action === 'disable') {
            // eslint-disable-next-line no-await-in-loop
            await this.graph.request('PATCH', `/users/${mail}/mailboxSettings`, { automaticRepliesSetting: { status: 'disabled' } });
            console.log(`[afwezig] ${u.name}: melding uitgezet (verlof of sluiting geannuleerd)`);
          }
          if (d.state) states[u.email] = d.state; else delete states[u.email];
          row.result = d.reason;
        } catch (e) {
          if (e.status === 404) row.result = 'geen Microsoft 365-postvak met dit e-mailadres';
          else if (e.status === 403 || e.status === 401) {
            blocked = `geen toestemming in Microsoft 365 (applicatierecht MailboxSettings.ReadWrite ontbreekt) — Microsoft: ${String(e.message || '').slice(0, 200)}`;
            row.result = blocked;
          } else { row.result = `fout: ${e.message}`; console.warn(`[afwezig] ${u.name}:`, e.message); }
        }
      }
      await this._set(STATE_KEY, states);
      return this._finish({ error: blocked, users: out });
    } catch (e) {
      console.warn('[afwezig]', e.message);
      return this._finish({ error: e.message, users: [] });
    } finally { this._running = false; }
  }

  async _finish(status) {
    const value = { at: new Date().toISOString(), ...status };
    await this._set(STATUS_KEY, value).catch(() => {});
    return value;
  }
}

module.exports = { OutOfOfficeService, periodsWith, leavePeriods, currentPeriod, nextWorkday, isHoliday, decide, replyHtml, DEFAULT_TEXT };
