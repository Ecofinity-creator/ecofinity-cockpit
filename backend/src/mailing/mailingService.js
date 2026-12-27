const crypto = require('crypto');
const T = require('../mail/mailTemplates');

/**
 * Mailingcampagnes naar bestaande klanten (dec 2026).
 *
 * - Doelgroep = Teamleader-contacten/-bedrijven met één of meer tags (bv. "Zonnepanelen").
 * - Overgeslagen: geen e-mailadres, gedeactiveerd, Teamleader-veld marketing_mails_consent = false,
 *   of uitgeschreven via de link in een eerdere campagne.
 * - Verzending via Microsoft 365 (info@), gespreid (standaard 20 per minuut, max 2.000 per dag),
 *   enkel ma–za 8–20 u. Elke mail heeft een persoonlijke uitschrijflink.
 * - Uitschrijven = in de cockpit bewaard én marketing_mails_consent in Teamleader op false.
 * - Tags aanvullen: de cockpit stelt tags voor op basis van gewonnen deals (titel / "Type offerte");
 *   na goedkeuring zet de cockpit ze in Teamleader (contacts.tag / companies.tag).
 */

const SETTINGS_KEY = 'mailing_config';

/** Productgroepen: herkenning in de dealtitel of het veld "Type offerte" + standaard tagnaam in Teamleader. */
const CATEGORIES = [
  { key: 'zonnepanelen', label: 'Zonnepanelen', tag: 'Zonnepanelen', re: /zonnepan|\bpv\b|pv-installatie|omvormer|panelen/ },
  { key: 'thuisbatterij', label: 'Thuisbatterij', tag: 'Thuisbatterij', re: /batt?t?erij|thuisbat/ },
  { key: 'warmtepompboiler', label: 'Warmtepompboiler', tag: 'Warmtepompboiler', re: /warmtepompboiler|wp-?boiler/ },
  { key: 'lucht-water', label: 'Warmtepomp lucht-water', tag: 'Warmtepomp lucht-water', re: /lucht[\s/-]*water|monoblock/ },
  { key: 'geothermie', label: 'Warmtepomp geothermie', tag: 'Warmtepomp geothermie', re: /geotherm|bodem[\s/-]*water|grond[\s/-]*water|boring/ },
  { key: 'lucht-lucht', label: 'Warmtepomp lucht-lucht (airco)', tag: 'Warmtepomp lucht-lucht', re: /airco|lucht[\s/-]*lucht|multi-?split|\bsplit\b/ },
  { key: 'laadpunt', label: 'Laadpunt', tag: 'Laadpunt', re: /laadpa|laadpunt|laadstation|wallbox|laadinfra/ },
  { key: 'zonneboiler', label: 'Zonneboiler', tag: 'Zonneboiler', re: /zonneboiler/ },
  { key: 'ventilatie', label: 'Ventilatie', tag: 'Ventilatie', re: /ventilatie|\bwtw\b|systeem d\b/ },
  { key: 'cv-ketel', label: 'CV ketel', tag: 'CV ketel', re: /cv[\s-]*ketel|condensatieketel|gasketel|stookolieketel/ },
  { key: 'waterbehandeling', label: 'Waterbehandeling', tag: 'Waterbehandeling', re: /waterverzacht|waterontharder|waterfilter|water[\s-]*station|water[\s-]*behandel/ },
  { key: 'sanitair', label: 'Sanitair', tag: 'Sanitair', re: /sanitair|badkamer/ },
  { key: 'domotica', label: 'Domotica', tag: 'Domotica', re: /domotica|loxone|\bknx\b/ },
  { key: 'elektriciteit', label: 'Elektriciteit', tag: 'Elektriciteit', re: /elektri/ },
  { key: 'windenergie', label: 'Windenergie', tag: 'Windenergie', re: /windturbine|windmolen|windenergie/ },
];
// Dienstverlening, geen aankoop van een installatie: telt niet als "ooit gekocht".
const SERVICE_RE = /reinig|\bkuis|onderhoud|herstel|interventie|nazicht|keuring|verplaats/;

const DEFAULTS = {
  tagMap: Object.fromEntries(CATEGORIES.map((c) => [c.key, c.tag])),
  perMinute: 20,
  dailyMax: 2000,
  excludeTags: ['unsubscribed'], // klanten met deze Teamleader-tag krijgen nooit een campagne
  autoTag: true, // bij een gewonnen deal de duidelijke tags meteen in Teamleader zetten
};

/**
 * Welke tags zet de cockpit automatisch bij een gewonnen deal? Pure functie, getest.
 * De titel beslist. Het veld "Type offerte" stuurt de offertemails en staat soms op een ander product: het vult enkel
 * de soort warmtepomp aan. Zegt de titel niets, of "warmtepomp" zonder soort: twijfel, enkel in het logboek.
 */
function autoTagsFor(title, typeValue, tagMap) {
  const cats = purchased(title, typeValue);
  const tags = [...new Set(cats.map((c) => tagMap[c]).filter(Boolean))];
  const low = String(title || '').toLowerCase();
  if (SERVICE_RE.test(low)) return { tags, doubt: null };
  if (/warmtepomp(?!boiler)/.test(low) && !cats.some((c) => WP_KINDS.includes(c))) return { tags, doubt: 'warmtepomp zonder soort (lucht-water, geothermie of lucht-lucht?)' };
  if (!cats.length && detectCategories(typeValue).length) return { tags, doubt: `titel niet herkend; "Type offerte" staat op "${typeValue}", dat is niet overgenomen` };
  return { tags, doubt: null };
}

const WP_KINDS = ['lucht-water', 'geothermie', 'lucht-lucht'];
/** Productgroepen volgens de titel; "Type offerte" telt enkel voor de soort bij een warmtepomp. Pure functie, getest. */
function purchased(title, typeValue) {
  const cats = detectCategories(title);
  if (/warmtepomp(?!boiler)/i.test(title || '') && !SERVICE_RE.test(String(title).toLowerCase()) && !cats.some((c) => WP_KINDS.includes(c))) cats.push(...detectCategories(typeValue).filter((c) => WP_KINDS.includes(c)));
  return cats;
}

const PLACEHOLDERS = [
  { key: 'aanspreking', help: 'Beste Jan (voornaam), of Beste klant' },
  { key: 'voornaam', help: 'voornaam (indien gekend)' },
  { key: 'klant', help: 'volledige naam van de klant' },
];

const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const norm = (s) => String(s || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i;

/** Welke productgroepen zitten in deze dealtitel / keuzewaarde? Pure functie, getest. */
function detectCategories(...texts) {
  const t = texts.filter(Boolean).map((x) => String(x).toLowerCase()).join(' | ');
  if (!t.trim()) return [];
  const found = CATEGORIES.filter((c) => c.re.test(t)).map((c) => c.key);
  // enkel dienstverlening (reinigen, onderhoud ...) zonder iets anders in de titel: geen aankoop
  if (found.length && SERVICE_RE.test(t) && !/\+|plaatsing|installatie|levering/.test(t)) return [];
  return found;
}

/** Eerste bruikbare e-mailadres (primary eerst). */
function pickEmail(c) {
  const list = (c && Array.isArray(c.emails) ? c.emails : []).filter((e) => e && EMAIL_RE.test(String(e.email || '').trim()));
  const p = list.find((e) => e.type === 'primary') || list[0];
  return p ? String(p.email).trim() : null;
}

/**
 * Doelgroep uit Teamleader-records ([{type, rec}]) — pure functie, getest.
 * unsub: Set van uitgeschreven adressen (kleine letters).
 */
function buildAudience(items, unsub = new Set(), excludeTags = DEFAULTS.excludeTags) {
  const ex = new Set((excludeTags || []).map(norm));
  const recipients = []; const excluded = []; const seen = new Set();
  for (const { type, rec } of items) {
    if (!rec || !rec.id) continue;
    const key = `${type}:${rec.id}`;
    if (seen.has(key)) continue; seen.add(key);
    const sal = T.salutationFor(rec);
    const name = sal.klant || rec.name || [rec.first_name, rec.last_name].filter(Boolean).join(' ') || 'Onbekend';
    const email = pickEmail(rec);
    const base = { customerType: type, customerId: rec.id, name, email };
    if (rec.status && rec.status !== 'active') { excluded.push({ ...base, reason: 'gedeactiveerd in Teamleader' }); continue; }
    if (!email) { excluded.push({ ...base, reason: 'geen e-mailadres' }); continue; }
    const hit = (rec.tags || []).find((t) => ex.has(norm(t)));
    if (hit) { excluded.push({ ...base, reason: `tag "${hit}" in Teamleader` }); continue; }
    if (rec.marketing_mails_consent === false) { excluded.push({ ...base, reason: 'geen toestemming marketingmails (Teamleader)' }); continue; }
    if (unsub.has(email.toLowerCase())) { excluded.push({ ...base, reason: 'uitgeschreven' }); continue; }
    if (recipients.some((r) => r.email.toLowerCase() === email.toLowerCase())) { excluded.push({ ...base, reason: 'zelfde e-mailadres al in de lijst' }); continue; }
    recipients.push({ ...base, aanspreking: sal.aanspreking, voornaam: sal.voornaam || '' });
  }
  return { recipients, excluded };
}

/**
 * Tagvoorstellen per klant — pure functie, getest.
 * deals: [{ id, title, typeValue, customer: {type,id} }], current: Map("type:id" -> {name, tags[]}), tagMap: {cat: tagnaam}
 */
function computeProposals(deals, current, tagMap) {
  const per = new Map();
  for (const d of deals) {
    if (!d.customer || !d.customer.id) continue;
    const cats = purchased(d.title, d.typeValue);
    for (const cat of cats) {
      const tag = tagMap[cat];
      if (!tag) continue;
      const k = `${d.customer.type}:${d.customer.id}`;
      if (!per.has(k)) per.set(k, new Map());
      const m = per.get(k);
      if (!m.has(tag)) m.set(tag, []);
      m.get(tag).push(d.title || '(zonder titel)');
    }
  }
  const out = [];
  for (const [k, m] of per) {
    const [type, id] = k.split(':');
    const cur = current.get(k);
    if (!cur) continue; // klant bestaat niet (meer) in Teamleader
    const have = new Set((cur.tags || []).map(norm));
    for (const [tag, titles] of m) {
      if (have.has(norm(tag))) continue;
      out.push({ customerType: type, customerId: id, name: cur.name, tag, reason: [...new Set(titles)].slice(0, 3).join(' · ') });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'nl') || a.tag.localeCompare(b.tag, 'nl'));
}

/** Ma–za 8–20 u (Brussel). */
const FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
function inSendWindow(now = new Date()) {
  const p = Object.fromEntries(FMT.formatToParts(now).map((x) => [x.type, x.value]));
  const h = parseInt(p.hour, 10);
  return p.weekday !== 'Sun' && h >= 8 && h < 20;
}

const unsubFooter = (url) => `\n\n—\nJe ontvangt deze mail omdat je klant bent bij Ecofinity. Liever geen nieuws en acties meer van ons? Schrijf je hier uit: ${url}`;

class MailingService {
  constructor({ pool, client, mailService, publicBaseUrl }) {
    this.pool = pool;
    this.client = client;
    this.mailService = mailService;
    this.publicBaseUrl = String(publicBaseUrl || '').replace(/\/$/, '');
    this.scan = { running: false, startedAt: null, finishedAt: null, error: null, progress: '' };
    this._sending = false;
    this._timer = null;
    this._busyDeals = new Set();
  }

  get configured() { return !!(this.mailService && this.mailService.configured); }

  // ---------- instellingen ----------
  async getConfig() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      tagMap: { ...DEFAULTS.tagMap, ...(v.tagMap && typeof v.tagMap === 'object' ? v.tagMap : {}) },
      perMinute: intIn(v.perMinute, 1, 30, DEFAULTS.perMinute),
      dailyMax: intIn(v.dailyMax, 10, 9000, DEFAULTS.dailyMax),
      excludeTags: Array.isArray(v.excludeTags) ? v.excludeTags.map(String) : DEFAULTS.excludeTags,
      autoTag: v.autoTag === undefined ? DEFAULTS.autoTag : !!v.autoTag,
      autoTagSince: v.autoTagSince || null,
    };
  }

  async saveConfig(b = {}) {
    const cur = await this.getConfig();
    const tagMap = { ...cur.tagMap };
    if (b.tagMap && typeof b.tagMap === 'object') {
      for (const c of CATEGORIES) if (b.tagMap[c.key] !== undefined) tagMap[c.key] = String(b.tagMap[c.key] || '').trim().slice(0, 60);
    }
    const excludeTags = Array.isArray(b.excludeTags) ? [...new Set(b.excludeTags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20) : cur.excludeTags;
    const autoTag = b.autoTag === undefined ? cur.autoTag : !!b.autoTag;
    const next = { tagMap, perMinute: intIn(b.perMinute, 1, 30, cur.perMinute), dailyMax: intIn(b.dailyMax, 10, 9000, cur.dailyMax), excludeTags, autoTag, autoTagSince: cur.autoTagSince };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    return next;
  }

  /** Bestaande tags in Teamleader (tags.list) + de tags uit de koppeling. */
  async listTags() {
    const cfg = await this.getConfig();
    const set = new Set(Object.values(cfg.tagMap).filter(Boolean));
    let error = null;
    try {
      const all = await this.client.listAll('tags', { maxPages: 10 });
      for (const t of all) { const name = typeof t === 'string' ? t : (t.tag || t.name); if (name) set.add(String(name)); }
    } catch (e) { error = `Tags uit Teamleader ophalen lukte niet: ${e.message}`; }
    return { tags: [...set].sort((a, b) => a.localeCompare(b, 'nl')), error };
  }

  // ---------- doelgroep ----------
  async _unsubSet() {
    const r = await this.pool.query('SELECT email FROM mailing_unsubscribes');
    return new Set(r.rows.map((x) => String(x.email).toLowerCase()));
  }

  /** Alle contacten + bedrijven met minstens één van de tags (OF). */
  async _fetchTagged(tags) {
    const items = [];
    for (const tag of tags) {
      for (const [type, res] of [['contact', 'contacts'], ['company', 'companies']]) {
        // eslint-disable-next-line no-await-in-loop
        const list = await this.client.listAll(res, { filter: { tags: [tag] }, maxPages: 60 });
        for (const rec of list) items.push({ type, rec });
      }
    }
    // marketing_mails_consent zit niet altijd in de lijst: dan per klant navragen
    for (const it of items) {
      if (it.rec && it.rec.marketing_mails_consent === undefined) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const info = (await this.client.call(it.type === 'company' ? 'companies.info' : 'contacts.info', { id: it.rec.id })).data || {};
          it.rec = { ...it.rec, ...info };
        } catch (e) { /* onbereikbaar: blijft onbekend (= meenemen) */ }
      }
    }
    return items;
  }

  async audience(tags) {
    const clean = [...new Set((tags || []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 20);
    if (!clean.length) throw err('Kies minstens één tag.');
    const items = await this._fetchTagged(clean);
    return buildAudience(items, await this._unsubSet(), (await this.getConfig()).excludeTags);
  }

  // ---------- campagnes ----------
  _cleanCampaign(b) {
    const name = String(b.name || '').trim().slice(0, 120);
    const subject = String(b.subject || '').trim().slice(0, 200);
    const body = String(b.body || '').replace(/\r/g, '').trim().slice(0, 20000);
    const tags = [...new Set((Array.isArray(b.tags) ? b.tags : []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 20);
    if (!name) throw err('Geef de campagne een naam.');
    return { name, subject, body, tags };
  }

  async list() {
    const r = await this.pool.query(`SELECT c.*,
        (SELECT COUNT(*)::int FROM mailing_recipients r WHERE r.campaign_id = c.id) AS total,
        (SELECT COUNT(*)::int FROM mailing_recipients r WHERE r.campaign_id = c.id AND r.status = 'sent') AS sent,
        (SELECT COUNT(*)::int FROM mailing_recipients r WHERE r.campaign_id = c.id AND r.status = 'failed') AS failed,
        (SELECT COUNT(*)::int FROM mailing_recipients r WHERE r.campaign_id = c.id AND r.status = 'pending') AS pending,
        (SELECT COUNT(*)::int FROM mailing_recipients r WHERE r.campaign_id = c.id AND r.unsubscribed_at IS NOT NULL) AS unsubscribed
      FROM mailing_campaigns c ORDER BY c.created_at DESC LIMIT 200`);
    return { campaigns: r.rows, placeholders: PLACEHOLDERS, configured: this.configured, from: this.mailService && this.mailService.mailer ? this.mailService.mailer.from : null };
  }

  async get(id) {
    const c = (await this.pool.query('SELECT * FROM mailing_campaigns WHERE id = $1', [id])).rows[0];
    if (!c) throw err('Campagne niet gevonden.', 404);
    const rec = (await this.pool.query(`SELECT id, customer_type, customer_id, name, email, status, error, sent_at, unsubscribed_at
      FROM mailing_recipients WHERE campaign_id = $1 ORDER BY name`, [id])).rows;
    return { campaign: c, recipients: rec };
  }

  async save(id, b, author) {
    const v = this._cleanCampaign(b);
    if (id) {
      const cur = (await this.pool.query('SELECT status FROM mailing_campaigns WHERE id = $1', [id])).rows[0];
      if (!cur) throw err('Campagne niet gevonden.', 404);
      if (cur.status !== 'draft') throw err('Deze campagne is al verstuurd en kan niet meer gewijzigd worden. Dupliceer ze voor een nieuwe versie.');
      await this.pool.query('UPDATE mailing_campaigns SET name=$2, subject=$3, body=$4, tags=$5, updated_at=now(), updated_by=$6 WHERE id=$1',
        [id, v.name, v.subject, v.body, JSON.stringify(v.tags), author]);
      return this.get(id);
    }
    const r = await this.pool.query(`INSERT INTO mailing_campaigns (name, subject, body, tags, status, created_by, updated_by)
      VALUES ($1,$2,$3,$4,'draft',$5,$5) RETURNING id`, [v.name, v.subject, v.body, JSON.stringify(v.tags), author]);
    return this.get(r.rows[0].id);
  }

  async remove(id) {
    const cur = (await this.pool.query('SELECT status FROM mailing_campaigns WHERE id = $1', [id])).rows[0];
    if (!cur) throw err('Campagne niet gevonden.', 404);
    if (cur.status !== 'draft') throw err('Enkel een concept kan verwijderd worden.');
    await this.pool.query('DELETE FROM mailing_campaigns WHERE id = $1', [id]);
    return { ok: true };
  }

  async duplicate(id, author) {
    const { campaign: c } = await this.get(id);
    return this.save(null, { name: `${c.name} (kopie)`, subject: c.subject, body: c.body, tags: c.tags || [] }, author);
  }

  _render(c, r, token) {
    const vars = { aanspreking: r.aanspreking || 'Beste klant', voornaam: r.voornaam || '', klant: r.name || '' };
    const url = `${this.publicBaseUrl}/uitschrijven/${token}`;
    return { subject: T.render(c.subject, vars), body: T.render(c.body, vars) + unsubFooter(url) };
  }

  _check(c) {
    if (!c.subject || !c.body) throw err('Onderwerp en tekst zijn verplicht.');
    if (!this.configured) throw err('Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).');
  }

  async sendTest(id, to) {
    const addr = String(to || '').trim();
    if (!EMAIL_RE.test(addr)) throw err('Geef een geldig e-mailadres voor de testmail.');
    const { campaign: c } = await this.get(id);
    this._check(c);
    const m = this._render(c, { aanspreking: 'Beste Jan', voornaam: 'Jan', name: 'Jan Peeters' }, 'test');
    await this.mailService.mailer.send({ to: [addr], subject: `[TEST] ${m.subject}`, ...(await this.mailService._compose(m.body)) });
    return { ok: true };
  }

  /** Doelgroep vastleggen en de verzending starten (gespreid, op de achtergrond). */
  async start(id, author, { expectedCount } = {}) {
    const { campaign: c } = await this.get(id);
    if (c.status !== 'draft') throw err('Deze campagne is al gestart.');
    this._check(c);
    const { recipients } = await this.audience(c.tags || []);
    if (!recipients.length) throw err('Geen ontvangers voor deze tags (na uitsluitingen).');
    if (expectedCount !== undefined && Number(expectedCount) !== recipients.length) {
      throw err(`Het aantal ontvangers is intussen gewijzigd (${recipients.length} i.p.v. ${expectedCount}). Bekijk de doelgroep opnieuw en bevestig nog eens.`, 409);
    }
    const upd = await this.pool.query(`UPDATE mailing_campaigns SET status='sending', started_at=now(), started_by=$2 WHERE id=$1 AND status='draft' RETURNING id`, [id, author]);
    if (!upd.rows.length) throw err('Deze campagne is al gestart.');
    for (const r of recipients) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO mailing_recipients (campaign_id, customer_type, customer_id, name, email, aanspreking, voornaam, token, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending') ON CONFLICT (campaign_id, email) DO NOTHING`,
      [id, r.customerType, r.customerId, r.name, r.email, r.aanspreking, r.voornaam, crypto.randomBytes(18).toString('base64url')]);
    }
    setTimeout(() => this.tick().catch((e) => console.warn('[mailing]', e.message)), 500);
    return this.get(id);
  }

  async pause(id) {
    await this.pool.query(`UPDATE mailing_campaigns SET status='paused' WHERE id=$1 AND status='sending'`, [id]);
    return this.get(id);
  }

  async resume(id) {
    await this.pool.query(`UPDATE mailing_campaigns SET status='sending' WHERE id=$1 AND status='paused'`, [id]);
    setTimeout(() => this.tick().catch(() => {}), 500);
    return this.get(id);
  }

  async cancel(id) {
    await this.pool.query(`UPDATE mailing_campaigns SET status='cancelled', finished_at=now() WHERE id=$1 AND status IN ('sending','paused')`, [id]);
    await this.pool.query(`UPDATE mailing_recipients SET status='skipped', error='campagne gestopt' WHERE campaign_id=$1 AND status='pending'`, [id]);
    return this.get(id);
  }

  /** Elke minuut: volgende mails versturen (perMinute), binnen het verzendvenster en de daglimiet. */
  async tick({ now = new Date() } = {}) {
    if (this._sending) return { skipped: 'bezig' };
    this._sending = true;
    const stats = { sent: 0, failed: 0 };
    try {
      await this._retryTeamleaderOptOut().catch((e) => console.warn('[mailing] uitschrijving naar Teamleader:', e.message));
      if (!this._lastAuto || now.getTime() - this._lastAuto > 60 * 60 * 1000) { // vangnet; normaal meteen via autoTagDeal
        this._lastAuto = now.getTime();
        await this.runAutoTag({ now }).catch((e) => console.warn('[mailing] automatisch taggen:', e.message));
      }
      if (!this.configured || !inSendWindow(now)) return stats;
      const cfg = await this.getConfig();
      const today = (await this.pool.query(`SELECT COUNT(*)::int AS n FROM mailing_recipients WHERE status IN ('sent','failed') AND sent_at > date_trunc('day', now() AT TIME ZONE 'Europe/Brussels') AT TIME ZONE 'Europe/Brussels'`)).rows[0].n;
      const room = Math.max(0, Math.min(cfg.perMinute, cfg.dailyMax - today));
      if (!room) return stats;
      const due = (await this.pool.query(`SELECT r.*, c.subject, c.body FROM mailing_recipients r JOIN mailing_campaigns c ON c.id = r.campaign_id
        WHERE c.status = 'sending' AND r.status = 'pending' ORDER BY c.started_at, r.id LIMIT $1`, [room])).rows;
      const unsub = await this._unsubSet();
      const gap = Math.floor(55000 / Math.max(1, due.length));
      for (const r of due) {
        if (unsub.has(String(r.email).toLowerCase())) {
          await this.pool.query(`UPDATE mailing_recipients SET status='skipped', error='uitgeschreven' WHERE id=$1`, [r.id]); // eslint-disable-line no-await-in-loop
          continue;
        }
        const m = this._render({ subject: r.subject, body: r.body }, r, r.token);
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.mailService.mailer.send({ to: [r.email], subject: m.subject, ...(await this.mailService._compose(m.body)) });
          await this.pool.query(`UPDATE mailing_recipients SET status='sent', sent_at=now(), error=NULL WHERE id=$1`, [r.id]); // eslint-disable-line no-await-in-loop
          stats.sent += 1;
        } catch (e) {
          const tries = (Number(r.attempts) || 0) + 1;
          const final = tries >= 3;
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(`UPDATE mailing_recipients SET attempts=$2, status=$3, error=$4, sent_at=CASE WHEN $3='failed' THEN now() ELSE sent_at END WHERE id=$1`,
            [r.id, tries, final ? 'failed' : 'pending', String(e.message).slice(0, 300)]);
          stats.failed += 1;
          if (/throttl|429|too many/i.test(e.message)) break; // Microsoft remt af: volgende minuut verder
        }
        if (gap > 0 && due.length > 1) await new Promise((res) => setTimeout(res, gap)); // eslint-disable-line no-await-in-loop
      }
      // campagnes zonder openstaande mails afsluiten
      await this.pool.query(`UPDATE mailing_campaigns c SET status='done', finished_at=now() WHERE c.status='sending'
        AND NOT EXISTS (SELECT 1 FROM mailing_recipients r WHERE r.campaign_id = c.id AND r.status = 'pending')`);
      if (stats.sent || stats.failed) console.log(`[mailing] ${stats.sent} verstuurd, ${stats.failed} mislukt`);
      return stats;
    } finally { this._sending = false; }
  }

  startTimer() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick().catch((e) => console.warn('[mailing]', e.message)), 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  // ---------- uitschrijven (publiek) ----------
  async recipientByToken(token) {
    if (!/^[A-Za-z0-9_-]{10,60}$/.test(String(token || ''))) return null;
    return (await this.pool.query('SELECT * FROM mailing_recipients WHERE token = $1', [token])).rows[0] || null;
  }

  async unsubscribe(token) {
    const r = await this.recipientByToken(token);
    if (!r) throw err('Deze link is niet (meer) geldig.', 404);
    await this.pool.query('UPDATE mailing_recipients SET unsubscribed_at = COALESCE(unsubscribed_at, now()) WHERE id = $1', [r.id]);
    await this.pool.query(`INSERT INTO mailing_unsubscribes (email, customer_type, customer_id, campaign_id) VALUES ($1,$2,$3,$4)
      ON CONFLICT (email) DO NOTHING`, [String(r.email).toLowerCase(), r.customer_type, r.customer_id, r.campaign_id]);
    await this._optOutInTeamleader(String(r.email).toLowerCase()).catch((e) => console.warn('[mailing] uitschrijving naar Teamleader:', e.message));
    return { email: r.email };
  }

  async _optOutInTeamleader(email) {
    const u = (await this.pool.query('SELECT * FROM mailing_unsubscribes WHERE email = $1', [email])).rows[0];
    if (!u || u.tl_done || !u.customer_id) return;
    try {
      await this.client.call(u.customer_type === 'company' ? 'companies.update' : 'contacts.update', { id: u.customer_id, marketing_mails_consent: false });
      await this.pool.query('UPDATE mailing_unsubscribes SET tl_done = TRUE, tl_error = NULL WHERE email = $1', [email]);
    } catch (e) {
      await this.pool.query('UPDATE mailing_unsubscribes SET tl_error = $2 WHERE email = $1', [email, String(e.message).slice(0, 300)]);
      throw e;
    }
  }

  async _retryTeamleaderOptOut() {
    const r = await this.pool.query(`SELECT email FROM mailing_unsubscribes WHERE NOT tl_done AND customer_id IS NOT NULL ORDER BY at LIMIT 10`);
    for (const x of r.rows) await this._optOutInTeamleader(x.email).catch(() => {}); // eslint-disable-line no-await-in-loop
  }

  async unsubscribes() {
    return (await this.pool.query('SELECT email, customer_type, customer_id, at, tl_done, tl_error FROM mailing_unsubscribes ORDER BY at DESC LIMIT 500')).rows;
  }

  // ---------- automatisch taggen bij gewonnen deals ----------
  /** Deals die sinds het aanzetten gewonnen werden (lokale tabel deals, gevuld door de sync): elk één keer. */
  async runAutoTag({ now = new Date(), limit = 20 } = {}) {
    const cfg = await this.getConfig();
    if (!cfg.autoTag) return { skipped: 'uit' };
    if (!cfg.autoTagSince) {
      // eerste keer: "vanaf nu" (oudere klanten via de voorstellenlijst)
      const since = new Date(now.getTime()).toISOString().slice(0, 10);
      await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [SETTINGS_KEY, JSON.stringify({ ...cfg, autoTagSince: since })]);
      cfg.autoTagSince = since;
    }
    const todo = (await this.pool.query(`SELECT d.deal_id FROM deals d WHERE d.deal_closed_at >= $1::date AND d.deal_id NOT LIKE 'regie-%'
      AND NOT EXISTS (SELECT 1 FROM mailing_auto_tagged a WHERE a.deal_id = d.deal_id) ORDER BY d.deal_closed_at LIMIT $2`, [cfg.autoTagSince, limit])).rows;
    const stats = { tagged: 0, doubt: 0, nothing: 0, errors: 0 };
    for (const { deal_id: dealId } of todo) {
      if (this._busyDeals.has(dealId)) continue;
      const r = await this._tagDeal(dealId, cfg); // eslint-disable-line no-await-in-loop
      stats[r] = (stats[r] || 0) + 1;
    }
    if (stats.tagged || stats.doubt) console.log(`[mailing] automatisch getagd: ${stats.tagged}, twijfel: ${stats.doubt}`);
    return stats;
  }

  /** Meteen bij een gewonnen deal (dealsRepo.upsertDeal). Elke deal maar één keer. */
  async autoTagDeal(dealId, closedAt) {
    const cfg = await this.getConfig();
    if (!cfg.autoTag || !cfg.autoTagSince) return null; // nog nooit aangezet: de eerste ronde legt "vanaf" vast
    if (closedAt && String(closedAt).slice(0, 10) < cfg.autoTagSince) return null; // oude deal (historische sync)
    const done = await this.pool.query('SELECT 1 FROM mailing_auto_tagged WHERE deal_id = $1', [dealId]);
    if (done.rows.length) return null;
    if (this._busyDeals.has(dealId)) return null;
    this._busyDeals.add(dealId);
    try {
      const r = await this._tagDeal(dealId, cfg);
      if (r === 'tagged' || r === 'doubt') console.log(`[mailing] gewonnen deal ${dealId}: ${r}`);
      return r;
    } finally { this._busyDeals.delete(dealId); }
  }

  async _tagDeal(dealId, cfg) {
    const typeField = await this._typeFieldId().catch(() => null);
    let title = null; let customerName = null;
    try {
      const deal = (await this.client.call('deals.info', { id: dealId })).data || {};
      title = deal.title || null;
      if (deal.status && deal.status !== 'won') { await this._autoLog(dealId, title, null, [], 'nothing', 'deal niet (meer) gewonnen'); return 'nothing'; }
      const cf = typeField ? (deal.custom_fields || []).find((c) => c && c.definition && c.definition.id === typeField) : null;
      const tv = cf && cf.value != null ? (typeof cf.value === 'object' ? (cf.value.value || cf.value.name || '') : cf.value) : '';
      const cust = deal.lead && deal.lead.customer;
      const { tags, doubt } = autoTagsFor(title, tv, cfg.tagMap);
      if (!cust || !cust.id) { await this._autoLog(dealId, title, null, [], 'nothing', 'geen klant op de deal'); return 'nothing'; }
      const ep = cust.type === 'company' ? 'companies' : 'contacts';
      const c = (await this.client.call(`${ep}.info`, { id: cust.id })).data || {};
      customerName = c.name || [c.first_name, c.last_name].filter(Boolean).join(' ') || null;
      const have = new Set((c.tags || []).map(norm));
      const add = tags.filter((t) => !have.has(norm(t)));
      if (add.length) await this.client.call(`${ep}.tag`, { id: cust.id, tags: add });
      const result = add.length ? 'tagged' : doubt ? 'doubt' : 'nothing';
      const note = doubt || (tags.length && !add.length ? 'tag(s) stonden er al' : !tags.length ? 'geen productgroep herkend' : null);
      await this._autoLog(dealId, title, customerName, add, result, note);
      return result;
    } catch (e) {
      // fout: niet vastleggen, volgende ronde opnieuw (tenzij de deal niet meer bestaat)
      if (/not.?found|404/i.test(e.message)) await this._autoLog(dealId, title, customerName, [], 'error', String(e.message).slice(0, 200)).catch(() => {});
      else console.warn(`[mailing] automatisch taggen deal ${dealId}:`, e.message);
      return 'errors';
    }
  }

  async _autoLog(dealId, title, customer, tags, result, note) {
    await this.pool.query(`INSERT INTO mailing_auto_tagged (deal_id, title, customer, tags, result, note) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (deal_id) DO NOTHING`, [dealId, title, customer, JSON.stringify(tags), result, note]);
  }

  async autoTagLog() {
    const cfg = await this.getConfig();
    const r = await this.pool.query('SELECT deal_id, title, customer, tags, result, note, at FROM mailing_auto_tagged ORDER BY at DESC LIMIT 100');
    return { enabled: cfg.autoTag, since: cfg.autoTagSince, log: r.rows };
  }

  // ---------- tags aanvullen ----------
  /** Gewonnen deals overlopen en tagvoorstellen per klant opslaan (op de achtergrond). */
  async startScan() {
    if (this.scan.running) return this.scanStatus();
    this.scan = { running: true, startedAt: new Date().toISOString(), finishedAt: null, error: null, progress: 'gewonnen deals ophalen…' };
    this._scan().catch((e) => { this.scan.error = e.message; console.warn('[mailing] tagvoorstellen:', e.message); })
      .finally(() => { this.scan.running = false; this.scan.finishedAt = new Date().toISOString(); });
    return this.scanStatus();
  }

  async _scan() {
    const cfg = await this.getConfig();
    const raw = await this.client.listAll('deals', { filter: { status: ['won'] }, maxPages: 100 });
    const typeField = await this._typeFieldId().catch(() => null);
    const deals = raw.map((d) => {
      const lead = d.lead || {};
      const cf = typeField ? (d.custom_fields || []).find((c) => c && c.definition && c.definition.id === typeField) : null;
      const tv = cf && cf.value != null ? (typeof cf.value === 'object' ? (cf.value.value || cf.value.name || '') : cf.value) : '';
      return { id: d.id, title: d.title, typeValue: tv, customer: lead.customer || null };
    });
    this.scan.progress = `${deals.length} gewonnen deals, klantgegevens ophalen…`;
    const ids = { contact: new Set(), company: new Set() };
    for (const d of deals) if (d.customer && d.customer.id && ids[d.customer.type]) ids[d.customer.type].add(d.customer.id);
    const current = new Map();
    for (const [type, res] of [['contact', 'contacts'], ['company', 'companies']]) {
      const list = [...ids[type]];
      for (let i = 0; i < list.length; i += 100) {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.client.call(`${res}.list`, { filter: { ids: list.slice(i, i + 100) }, page: { size: 100, number: 1 } });
        for (const c of r.data || []) {
          const name = c.name || [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Onbekend';
          current.set(`${type}:${c.id}`, { name, tags: c.tags || [] });
        }
        this.scan.progress = `klantgegevens ${Math.min(i + 100, list.length)}/${list.length} (${type === 'company' ? 'bedrijven' : 'contacten'})`;
      }
    }
    const props = computeProposals(deals, current, cfg.tagMap);
    // vorige open voorstellen vervangen; toegepaste/genegeerde blijven bewaard
    await this.pool.query(`DELETE FROM mailing_tag_proposals WHERE status = 'pending'`);
    for (const p of props) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO mailing_tag_proposals (customer_type, customer_id, name, tag, reason, status)
        VALUES ($1,$2,$3,$4,$5,'pending') ON CONFLICT (customer_type, customer_id, tag) DO NOTHING`,
      [p.customerType, p.customerId, p.name, p.tag, p.reason]);
    }
    this.scan.progress = `klaar: ${props.length} voorstellen uit ${deals.length} gewonnen deals`;
  }

  async _typeFieldId() {
    const r = await this.pool.query(`SELECT value FROM settings WHERE key = 'quote_funnel_fields'`);
    const v = r.rows[0] && r.rows[0].value;
    return v && v.field && v.field.id ? v.field.id : null;
  }

  scanStatus() { return { ...this.scan }; }

  async proposals() {
    const r = await this.pool.query(`SELECT id, customer_type, customer_id, name, tag, reason, status, error, decided_at, decided_by
      FROM mailing_tag_proposals ORDER BY (status = 'pending') DESC, name, tag LIMIT 5000`);
    return { proposals: r.rows, scan: this.scanStatus() };
  }

  async applyProposals(ids, author) {
    const list = (await this.pool.query(`SELECT * FROM mailing_tag_proposals WHERE id = ANY($1::int[]) AND status IN ('pending','failed')`, [ids.map(Number).filter(Number.isFinite)])).rows;
    const per = new Map();
    for (const p of list) { const k = `${p.customer_type}:${p.customer_id}`; if (!per.has(k)) per.set(k, []); per.get(k).push(p); }
    let ok = 0; let failed = 0;
    for (const [k, ps] of per) {
      const [type, id] = k.split(':');
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.client.call(type === 'company' ? 'companies.tag' : 'contacts.tag', { id, tags: ps.map((p) => p.tag) });
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(`UPDATE mailing_tag_proposals SET status='applied', error=NULL, decided_at=now(), decided_by=$2 WHERE id = ANY($1::int[])`, [ps.map((p) => p.id), author]);
        ok += ps.length;
      } catch (e) {
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(`UPDATE mailing_tag_proposals SET status='failed', error=$2 WHERE id = ANY($1::int[])`, [ps.map((p) => p.id), String(e.message).slice(0, 300)]);
        failed += ps.length;
      }
    }
    return { applied: ok, failed };
  }

  async ignoreProposals(ids, author) {
    await this.pool.query(`UPDATE mailing_tag_proposals SET status='ignored', decided_at=now(), decided_by=$2 WHERE id = ANY($1::int[]) AND status IN ('pending','failed')`, [ids.map(Number).filter(Number.isFinite), author]);
    return { ok: true };
  }
}

module.exports = { MailingService, CATEGORIES, detectCategories, autoTagsFor, buildAudience, computeProposals, pickEmail, inSendWindow, PLACEHOLDERS };
