/**
 * Sluitingsperiodes van Ecofinity (bv. kerstverlof, bouwverlof).
 *
 *  - Klantmails van de cockpit: vanaf NOTICE_DAYS dagen vóór de sluiting tot en met de laatste
 *    sluitingsdag staat er automatisch een melding boven de handtekening (mailSignature.setNotice).
 *  - Afwezigheidsmelding: tijdens de sluiting krijgt iedereen met een Teamleader-account de
 *    sluitingstekst in plaats van de verlofmelding (zie outOfOfficeService).
 *  - Outlook-mails van medewerkers: Microsoft laat niet toe hun handtekening aan te passen. De cockpit
 *    maakt daarom een kant-en-klare Exchange-PowerShell-opdracht voor een mailregel met begin- en
 *    einddatum; die voer je één keer per sluiting uit.
 */
const Sig = require('../mail/mailSignature');
const { nextWorkday } = require('./outOfOfficeService');

const KEY = 'closures';
const NOTICE_DAYS = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAYS = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];
const DEFAULT_NOTICE = 'Opgelet: Ecofinity is gesloten van {van} tot en met {tot}. Vanaf {terug} staan we weer voor u klaar.';
const DEFAULT_REPLY = 'Beste,\n\nBedankt voor uw bericht. Ecofinity is gesloten van {van} tot en met {tot}. Uw mail wordt in tussentijd niet gelezen. Vanaf {terug} zijn we terug bereikbaar.';
const MARKER = 'Ecofinity is gesloten van'; // staat in de standaardmelding; regel slaat mails over die dit al bevatten
const fail = (status, message) => Object.assign(new Error(message), { status });

const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmt = (date) => date.split('-').reverse().join('/');
const long = (date) => `${DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()]} ${fmt(date)}`;
const todayBe = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(now);

/** Velden voor de teksten van één sluiting. */
function closureVals(c) { return { van: fmt(c.from), tot: fmt(c.to), terug: long(nextWorkday(c.to)) }; }
const fill = (text, vals) => String(text || '').replace(/\{(\w+)\}/g, (m, k) => (vals[k] != null ? vals[k] : m));

/** Sluiting waarvoor nu een melding in de klantmails hoort (pure functie, getest). */
function noticeFor(closures, now = new Date()) {
  const t = todayBe(now);
  return (closures || []).filter((c) => addDays(c.from, -NOTICE_DAYS) <= t && t <= c.to).sort((a, b) => a.from.localeCompare(b.from))[0] || null;
}

/** Melding als HTML-blok boven de handtekening. */
function noticeHtml(c) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;margin-top:18px;padding:10px 14px;border-left:4px solid #F7941D;background:#FFF6EC;color:#222222;">${esc(fill(c.notice || DEFAULT_NOTICE, closureVals(c))).replace(/\n/g, '<br>')}</div>`;
}

/** Exchange-PowerShell voor de mailregel (pure functie, getest). */
function powershell(c, { organization = 'ecofinity.eu', adminUpn = '' } = {}) {
  const name = `Ecofinity sluiting ${c.from}`;
  const banner = noticeHtml(c).replace(/margin-top:18px;/, 'margin-bottom:14px;').replace(/'/g, "''");
  const marker = (c.notice && !c.notice.includes(MARKER.slice(0, 20)) ? fill(c.notice, closureVals(c)).slice(0, 60) : MARKER).replace(/'/g, "''");
  const lines = [
    '# Eenmalig: module installeren (als die er nog niet is)',
    'Install-Module ExchangeOnlineManagement -Scope CurrentUser',
    '',
    `Connect-ExchangeOnline${adminUpn ? ` -UserPrincipalName ${adminUpn}` : ''}`,
    '',
    `# Mailregel: melding bovenaan elke mail naar buiten, van ${fmt(addDays(c.from, -NOTICE_DAYS))} tot en met ${fmt(c.to)}`,
    `Get-TransportRule -Identity '${name}' -ErrorAction SilentlyContinue | Remove-TransportRule -Confirm:$false`,
    `New-TransportRule -Name '${name}' \``,
    '  -FromScope InOrganization -SentToScope NotInOrganization `',
    `  -ActivationDate ([datetime]'${addDays(c.from, -NOTICE_DAYS)}T00:00:00') -ExpiryDate ([datetime]'${addDays(c.to, 1)}T00:00:00') \``,
    '  -ApplyHtmlDisclaimerLocation Prepend -ApplyHtmlDisclaimerFallbackAction Wrap `',
    `  -ApplyHtmlDisclaimerText '${banner}' \``,
    `  -ExceptIfSubjectOrBodyContainsWords '${marker}' \``,
    "  -ExceptIfHeaderContainsMessageHeader 'X-Ecofinity-Cockpit' -ExceptIfHeaderContainsWords '1'",
    '',
    'Disconnect-ExchangeOnline -Confirm:$false',
  ];
  return { name, organization, script: lines.join('\n'), remove: `Connect-ExchangeOnline\nGet-TransportRule -Identity '${name}' | Remove-TransportRule -Confirm:$false\nDisconnect-ExchangeOnline -Confirm:$false` };
}

/** Invoer -> nette sluiting (pure functie, getest). */
function validate(b, existing = []) {
  const from = String(b.from || ''); const to = String(b.to || '');
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw fail(400, 'Kies een begin- en einddatum.');
  if (to < from) throw fail(400, 'De einddatum ligt voor de begindatum.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 92) throw fail(400, 'Een sluiting kan maximaal 3 maanden duren.');
  const id = b.id ? String(b.id).slice(0, 40) : `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clash = existing.find((c) => c.id !== id && c.from <= to && c.to >= from);
  if (clash) throw fail(409, `Overlapt met de sluiting van ${fmt(clash.from)} t/m ${fmt(clash.to)}.`);
  const text = (v, d) => (v == null || !String(v).trim() ? d : String(v).slice(0, 2000));
  return { id, from, to, label: String(b.label || '').trim().slice(0, 80) || null, notice: text(b.notice, DEFAULT_NOTICE), reply: text(b.reply, DEFAULT_REPLY), ruleDone: !!b.ruleDone };
}

class ClosureService {
  constructor({ pool, onChange = null }) { this.pool = pool; this.onChange = onChange; this._cache = null; }

  async list() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [KEY]).catch(() => ({ rows: [] }));
    const all = (r.rows[0] && Array.isArray(r.rows[0].value)) ? r.rows[0].value : [];
    this._cache = all;
    return all.slice().sort((a, b) => a.from.localeCompare(b.from));
  }

  /** Lopende en komende sluitingen (afgelopen worden niet meer gebruikt). */
  async active(now = new Date()) { const t = todayBe(now); return (await this.list()).filter((c) => c.to >= t); }

  async _save(all) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [KEY, JSON.stringify(all)]);
    this._cache = all;
    await this.refreshNotice();
    if (this.onChange) { try { this.onChange(); } catch (e) { /* niet kritiek */ } }
  }

  async upsert(body) {
    const all = await this.list();
    const c = validate(body || {}, all);
    const i = all.findIndex((x) => x.id === c.id);
    // datums gewijzigd -> mailregel moet opnieuw
    if (i >= 0 && body.ruleDone == null) {
      const changed = all[i].from !== c.from || all[i].to !== c.to || all[i].notice !== c.notice;
      c.ruleDone = changed ? false : !!all[i].ruleDone;
    }
    if (i >= 0) all[i] = c; else all.push(c);
    await this._save(all);
    return { ok: true, closure: c };
  }

  async remove(id) {
    const all = await this.list();
    const c = all.find((x) => x.id === String(id));
    if (!c) throw fail(404, 'Sluiting niet gevonden.');
    await this._save(all.filter((x) => x.id !== c.id));
    return { ok: true, removed: c, removeScript: powershell(c).remove };
  }

  /** Melding in de klantmails bijwerken (bij wijziging en elke achtergrondronde). */
  async refreshNotice(now = new Date()) {
    const c = noticeFor(this._cache || await this.list(), now);
    Sig.setNotice(c ? noticeHtml(c) : null);
    return c;
  }

  async overview(now = new Date()) {
    const items = await this.list();
    const t = todayBe(now);
    return {
      noticeDays: NOTICE_DAYS, defaultNotice: DEFAULT_NOTICE, defaultReply: DEFAULT_REPLY, fields: ['van', 'tot', 'terug', 'naam'],
      items: items.map((c) => ({ ...c, past: c.to < t, noticeFrom: addDays(c.from, -NOTICE_DAYS), back: nextWorkday(c.to), powershell: powershell(c).script })),
    };
  }
}

module.exports = { ClosureService, noticeFor, noticeHtml, powershell, validate, closureVals, fill, DEFAULT_NOTICE, DEFAULT_REPLY, NOTICE_DAYS };
