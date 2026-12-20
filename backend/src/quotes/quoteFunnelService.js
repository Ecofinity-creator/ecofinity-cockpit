/**
 * Offerte-mailreeks (vervangt de MailCamp-funnel van zonnedak-ai-proxy).
 *
 * Komt een open deal in de dealfase "Offerte verzonden", dan krijgt de klant 3 opvolgmails
 * (standaard: meteen, na 4 en na 10 dagen) vanaf info@ via Microsoft 365. De reeks STOPT vanzelf zodra:
 *   - de deal gewonnen is (klant besteld) of verloren,
 *   - de klant antwoordt (infobox of meegelezen mailbox),
 *   - iemand de reeks in de cockpit stopzet.
 * Vlak voor elke mail wordt de deal opnieuw in Teamleader opgevraagd: een klant die besteld heeft,
 * krijgt nooit nog "Nog iets te verduidelijken?".
 *
 * Welke reeks: het keuzeveld op de deal (standaard "Type warmtepomp", uit te breiden met zonnepanelen,
 * batterij, ...). ELKE keuzewaarde van dat veld is automatisch een eigen reeks; per waarde kan je de
 * mails uitzetten. Is het veld leeg, dan (optioneel) de dealtitel als vangnet voor zonnepanelen/batterij.
 * Teksten per reeks en per mail in Instellingen; zonder eigen tekst geldt de algemene tekst.
 *
 * Bij de eerste ronde na het aanzetten worden de offertes die al in de fase staan enkel genoteerd
 * ('baseline'): de oude funnel heeft die al gemaild.
 */
const T = require('../mail/mailTemplates');
const FUNNEL_TEXTS = require('./quoteFunnelTexts');

const SETTINGS_KEY = 'quote_funnel';
const FIELDS_KEY = 'quote_funnel_fields';
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const STEPS = [1, 2, 3];
const ENROL_MAX_PER_RUN = 8; // Teamleader-client is gethrottled (1 call / 2 s)
const SEND_MAX_PER_RUN = 8;
const MAX_ATTEMPTS = 3;
const NOMATCH_RECHECK_MS = 12 * 3600 * 1000; // dealveld/titel later ingevuld? twee keer per dag opnieuw kijken
const NOMATCH_GIVE_UP_DAYS = 21;
const FMT_BE_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });

/** Gekende waarden (labels + vangnet op de titel). De echte lijst komt uit het Teamleader-veld. */
const KNOWN = [
  { key: 'lucht-lucht', label: 'Lucht-lucht' },
  { key: 'lucht-water', label: 'Lucht-water' },
  { key: 'geothermie', label: 'Geothermie' },
  { key: 'monoblock', label: 'Monoblock' },
  { key: 'warmtepompboiler', label: 'Warmtepompboiler' },
  { key: 'zonnepanelen-batterij', label: 'Zonnepanelen + batterij' },
  { key: 'thuisbatterij', label: 'Thuisbatterij' },
  { key: 'zonnepanelen', label: 'Zonnepanelen' },
  { key: 'reiniging-zonnepanelen', label: 'Reiniging zonnepanelen' },
];
/** Reiniging herkennen we aan de dealtitel; die gaat voor op het veld (dat staat soms nog op bv. Thuisbatterij). */
const CLEANING_RE = /reinig|\bkuis/;
const CLEANING_KEY = 'reiniging-zonnepanelen';
/** Vangnet op de dealtitel (enkel als het veld leeg is): welke soort waarde zoeken we in de veldopties? */
const TITLE_RULES = [
  { test: (t) => /zonnepan|\bpv\b/.test(t) && /batt?t?erij/.test(t), want: (k) => /zon|pv/.test(k) && /batt?t?erij/.test(k), fallback: 'zonnepanelen-batterij' },
  { test: (t) => /batt?t?erij/.test(t), want: (k) => /batt?t?erij/.test(k) && !/zon|pv/.test(k), fallback: 'thuisbatterij' },
  { test: (t) => /zonnepan|\bpv\b/.test(t), want: (k) => /zonnepan|\bpv\b/.test(k) && !/batt?t?erij/.test(k), fallback: 'zonnepanelen' },
];

const PLACEHOLDERS = [
  { key: 'aanspreking', help: 'Beste Jan (voornaam), of Beste klant' },
  { key: 'voornaam', help: 'voornaam van de klant (indien gekend)' },
  { key: 'klant', help: 'volledige klantnaam' },
  { key: 'offerte', help: 'titel van de deal, bv. "Thuisbatterij 10 kWh"' },
];

const FOOTER = 'Je krijgt deze mail omdat je een offerte van Ecofinity ontving. Liever geen opvolgmails meer? Antwoord dan gewoon op deze mail.';

/** Algemene teksten (gelden voor elke reeks zonder eigen tekst). Onderwerpen = die van de MailCamp-reeks. */
const DEFAULT_TEMPLATES = {
  1: {
    subject: 'Je offerte goed ontvangen?',
    body: '{aanspreking},\n\nJe ontving onlangs onze offerte voor "{offerte}". We willen even nagaan of alles goed aangekomen is en of de offerte duidelijk is.\n\n'
      + 'Heb je vragen over de installatie, de planning of de prijs? Antwoord gerust op deze mail of bel ons op 055 49 58 65.\n\nHet Ecofinity Team',
  },
  2: {
    subject: 'De cijfers achter je offerte',
    body: '{aanspreking},\n\nEen investering in je woning wil je goed onderbouwd zien. Graag lichten we de cijfers achter je offerte voor "{offerte}" toe: '
      + 'wat de installatie je oplevert, hoe lang het duurt voor je ze terugverdient en op welke premies je mogelijk recht hebt.\n\n'
      + 'Zullen we dat even samen overlopen? Antwoord op deze mail of bel ons op 055 49 58 65.\n\nHet Ecofinity Team',
  },
  3: {
    subject: 'Nog iets te verduidelijken?',
    body: '{aanspreking},\n\nWe stuurden je enige tijd geleden een offerte voor "{offerte}". Is er nog iets dat we kunnen verduidelijken of aanpassen?\n\n'
      + 'Wil je verder gaan, dan plannen we graag de volgende stap met je in. Antwoord gewoon op deze mail of bel ons op 055 49 58 65.\n\nHet Ecofinity Team',
  },
};

const DEFAULTS = {
  enabled: false, // pas aan na controle in Instellingen
  phaseName: 'Offerte verzonden',
  fieldName: 'Type offerte', // keuzeveld op de deal dat de reeks bepaalt (vroeger 'Type warmtepomp')
  titleFallback: true, // veld leeg -> dealtitel (zonnepanelen/batterij) als vangnet
  off: ['andere-offerte'], // keuzewaarden zonder mails
  skipTitleWords: ['onderhoud'], // dienst-offertes zonder eigen reeks: geen verkoopmails (reinigen heeft een eigen reeks)
  delays: [0, 4, 10], // dagen na het inschrijven (MailCamp: direct / 96 u / 240 u)
  templates: {}, // { "<funnel|default>:<stap>": { subject, body, enabled } }
};

const normName = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const normValue = (v) => String(v == null ? '' : (typeof v === 'object' ? (v.value || v.name || '') : v)).trim().toLowerCase().replace(/[\s/_]+/g, '-');
const intIn = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };

/** Sleutel van een keuzewaarde: "Zonnepanelen + batterij" -> "zonnepanelen-batterij". */
const keyOf = (v) => normValue(v).replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

/**
 * Welke reeks hoort bij deze deal? field = { id, options: [{ id, key, label }] } of null.
 * Geeft { key, label, via } of { key: null, reason }. Pure functie, getest.
 */
function matchFunnel(deal, field, cfg = {}) {
  const off = new Set(cfg.off || []);
  const options = (field && field.options) || [];
  const title = String((deal && deal.title) || '').toLowerCase();
  const done = (key, label, via) => (off.has(key) ? { key: null, reason: `geen mails voor "${label}" (Instellingen)` } : { key, label, via });
  // reiniging zonnepanelen: eigen reeks, ook als het veld op iets anders staat
  if (CLEANING_RE.test(title)) {
    const opt = options.find((o) => /reinig|kuis/.test(o.key));
    return done(opt ? opt.key : CLEANING_KEY, opt ? opt.label : 'Reiniging zonnepanelen', 'titel');
  }
  // andere dienst-offerte (onderhoud ...): de verkoopmails passen niet, ook al staat het veld op bv. "Thuisbatterij"
  const skip = (cfg.skipTitleWords || DEFAULTS.skipTitleWords).map((w) => String(w).trim().toLowerCase()).filter(Boolean).find((w) => title.includes(w));
  if (skip) return { key: null, reason: `dienst-offerte ("${skip}" in de titel): geen opvolgmails` };
  if (field && field.id) {
    const cf = ((deal && deal.custom_fields) || []).find((c) => c && c.definition && c.definition.id === field.id);
    const raw = cf && cf.value != null ? (typeof cf.value === 'object' ? (cf.value.value || cf.value.name || cf.value.id || '') : cf.value) : '';
    if (String(raw).trim()) {
      const opt = options.find((o) => o.id === raw) || options.find((o) => o.key === keyOf(raw));
      const key = opt ? opt.key : keyOf(raw);
      return done(key, opt ? opt.label : String(raw).trim(), 'veld');
    }
  }
  if (cfg.titleFallback !== false) {
    const rule = TITLE_RULES.find((r) => r.test(title));
    if (rule) {
      const opt = options.find((o) => rule.want(o.key));
      const key = opt ? opt.key : rule.fallback;
      return done(key, opt ? opt.label : (KNOWN.find((k) => k.key === key) || {}).label || key, 'titel');
    }
  }
  const fname = cfg.fieldName || DEFAULTS.fieldName;
  if (!field || !field.id) return { key: null, reason: `dealveld "${fname}" niet gevonden in Teamleader` };
  return { key: null, reason: `dealveld "${fname}" is niet ingevuld` };
}

/** Moet nu de volgende mail van deze reeks vertrekken? Pure functie, getest. */
function isDue(row, cfg, now = new Date()) {
  if (row.status !== 'active') return false;
  const step = Number(row.next_step) || 1;
  if (step > STEPS.length) return false;
  const days = cfg.delays[step - 1] || 0;
  return now.getTime() >= new Date(row.enrolled_at).getTime() + days * 864e5;
}

/** Ma–za tussen 8 en 19 uur (Brussel). */
function inSendHours(now = new Date()) {
  const parts = Object.fromEntries(FMT_BE_PARTS.formatToParts(now).map((p) => [p.type, p.value]));
  const h = parseInt(parts.hour, 10);
  return parts.weekday !== 'Sun' && h >= 8 && h < 19;
}

/** Aantal verzenduren (ma–za 8–19 u) tussen twee momenten, per kwartier geteld (max. 14 dagen). */
function sendHoursBetween(from, to) {
  const step = 15 * 60000;
  let t = Math.max(from, to - 14 * 864e5); let n = 0;
  for (; t < to; t += step) if (inSendHours(new Date(t))) n += 1;
  return n / 4;
}

function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars[k];
    return v == null || v === '' ? `[${k} invullen]` : String(v);
  });
}

/**
 * Tekst voor reeks + stap. Volgorde: eigen tekst van de reeks > standaardtekst van de reeks (MailCamp)
 * > eigen algemene tekst > algemene standaard. Aan/uit hangt aan de eigen tekst van de reeks, anders de algemene.
 */
function resolveTemplate(cfg, funnelKey, step) {
  const own = cfg.templates[`${funnelKey}:${step}`];
  const gen = cfg.templates[`default:${step}`];
  const fdef = (FUNNEL_TEXTS[funnelKey] || {})[step];
  let src; let source;
  if (own && own.subject && own.body) { src = own; source = 'reeks'; }
  else if (fdef) { src = fdef; source = 'standaard reeks'; }
  else if (gen && gen.subject && gen.body) { src = gen; source = 'algemeen'; }
  else { src = DEFAULT_TEMPLATES[step]; source = 'standaard'; }
  const enabled = own ? own.enabled !== false : (gen ? gen.enabled !== false : true);
  return { subject: src.subject, body: src.body, enabled, source };
}

class QuoteFunnelService {
  constructor({ pool, client, quoteService, mailService }) {
    this.pool = pool;
    this.client = client;
    this.quoteService = quoteService;
    this.mailService = mailService;
    this.running = false;
    this.lastRun = null;
    this.lastOkAt = null; // laatste ronde die volledig doorliep (fase gevonden, geen fatale fout)
    this.startedAt = Date.now();
  }

  get configured() { return !!(this.mailService && this.mailService.configured); }

  async getConfig() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    const delays = Array.isArray(v.delays) && v.delays.length === 3 ? v.delays.map((d, i) => intIn(d, 0, 90, DEFAULTS.delays[i])) : DEFAULTS.delays;
    return {
      enabled: v.enabled === undefined ? DEFAULTS.enabled : !!v.enabled,
      phaseName: v.phaseName ? String(v.phaseName) : DEFAULTS.phaseName,
      fieldName: v.fieldName ? String(v.fieldName) : DEFAULTS.fieldName,
      titleFallback: v.titleFallback === undefined ? DEFAULTS.titleFallback : !!v.titleFallback,
      off: Array.isArray(v.off) ? v.off.map(String) : DEFAULTS.off,
      skipTitleWords: Array.isArray(v.skipTitleWords) ? v.skipTitleWords.map(String) : DEFAULTS.skipTitleWords,
      delays,
      templates: v.templates && typeof v.templates === 'object' ? v.templates : {},
      activatedAt: v.activatedAt || null,
    };
  }

  async saveConfig(b = {}, author = null) {
    const cur = await this.getConfig();
    const delays = Array.isArray(b.delays) ? b.delays.slice(0, 3).map((d, i) => intIn(d, 0, 90, cur.delays[i])) : cur.delays;
    if (!(delays[0] <= delays[1] && delays[1] <= delays[2])) throw Object.assign(new Error('De wachttijden moeten oplopen (mail 1 ≤ mail 2 ≤ mail 3).'), { status: 400 });
    const phaseName = b.phaseName === undefined ? cur.phaseName : String(b.phaseName || '').trim().slice(0, 100);
    if (!phaseName) throw Object.assign(new Error('Geef de naam van de dealfase.'), { status: 400 });
    const fieldName = b.fieldName === undefined ? cur.fieldName : String(b.fieldName || '').trim().slice(0, 100);
    if (!fieldName) throw Object.assign(new Error('Geef de naam van het dealveld.'), { status: 400 });
    const titleFallback = b.titleFallback === undefined ? cur.titleFallback : !!b.titleFallback;
    const off = Array.isArray(b.off) ? [...new Set(b.off.map((x) => keyOf(x)).filter(Boolean))].slice(0, 50) : cur.off;
    const skipTitleWords = Array.isArray(b.skipTitleWords) ? [...new Set(b.skipTitleWords.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, 30) : cur.skipTitleWords;
    const enabled = b.enabled === undefined ? cur.enabled : !!b.enabled;
    if (enabled && !this.configured) throw Object.assign(new Error('Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).'), { status: 400 });
    const next = { ...cur, enabled, phaseName, fieldName, titleFallback, off, skipTitleWords, delays, activatedAt: enabled && !cur.enabled ? new Date().toISOString() : cur.activatedAt, updatedBy: author };
    await this._saveRaw(next);
    if (fieldName !== cur.fieldName) { this._field = null; await this.pool.query('DELETE FROM settings WHERE key = $1', [FIELDS_KEY]).catch(() => {}); }
    return next;
  }

  async saveTemplate({ funnel, step, subject, body, enabled = true }) {
    const key = funnel === 'default' ? 'default' : keyOf(funnel);
    if (!key) throw Object.assign(new Error('Onbekende reeks.'), { status: 400 });
    const st = intIn(step, 1, 3, 0);
    if (!STEPS.includes(st)) throw Object.assign(new Error('Ongeldige mail.'), { status: 400 });
    const cfg = await this.getConfig();
    const s = String(subject || '').trim().slice(0, 200);
    const t = String(body || '').trim().slice(0, 8000);
    if (!s || !t) throw Object.assign(new Error('Onderwerp en tekst zijn verplicht.'), { status: 400 });
    cfg.templates[`${key}:${st}`] = { subject: s, body: t, enabled: enabled !== false };
    await this._saveRaw(cfg);
    return { ok: true };
  }

  async deleteTemplate({ funnel, step }) {
    const cfg = await this.getConfig();
    delete cfg.templates[`${String(funnel || '')}:${intIn(step, 1, 3, 0)}`];
    await this._saveRaw(cfg);
    return { ok: true };
  }

  async _saveRaw(cfg) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify(cfg)]);
  }

  /** Het keuzeveld op de deal + zijn keuzewaarden (6 uur bewaard; ververs via Instellingen). */
  async _getField(cfg, { refresh = false } = {}) {
    if (!refresh) {
      const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [FIELDS_KEY]).catch(() => ({ rows: [] }));
      const saved = (r.rows[0] && r.rows[0].value) || {};
      if (saved.at && saved.name === cfg.fieldName && Date.now() - Date.parse(saved.at) < 6 * 3600 * 1000) return saved.field || null;
    }
    const defs = await this.client.listAll('customFieldDefinitions', { maxPages: 10 });
    const want = normName(cfg.fieldName);
    const lab = (x) => normName(x.label || x.name || '');
    const isDeal = (x) => /deal/i.test(String(x.context || ''));
    // exact op een dealveld; anders exact op eender welk veld; anders "bevat" op een dealveld
    const def = defs.find((x) => isDeal(x) && lab(x) === want) || defs.find((x) => lab(x) === want)
      || defs.find((x) => isDeal(x) && lab(x).includes(want));
    // diagnose voor Instellingen: welke velden geeft Teamleader terug?
    this._fieldDiag = {
      total: defs.length,
      contexts: [...new Set(defs.map((x) => String(x.context || '?')))],
      dealLabels: defs.filter(isDeal).map((x) => `${x.label || x.name || '?'}${x.type ? ` (${x.type})` : ''}`).slice(0, 40),
    };
    let field = null;
    if (def) {
      let info = def;
      if (!(def.configuration && def.configuration.options)) {
        info = (await this.client.call('customFieldDefinitions.info', { id: def.id }).catch(() => ({ data: def }))).data || def;
      }
      const opts = (info.configuration && info.configuration.options) || [];
      field = {
        id: def.id, label: def.label, type: info.type || def.type || null,
        options: opts.map((o) => ({ id: o.id || null, label: String(o.value || o.name || o.label || ''), key: keyOf(o.value || o.name || o.label || '') })).filter((o) => o.key),
      };
    } else console.warn(`[offertemails] dealveld "${cfg.fieldName}" niet gevonden in Teamleader`);
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [FIELDS_KEY, JSON.stringify({ at: new Date().toISOString(), name: cfg.fieldName, field })]);
    return field;
  }

  /** Open deals die nu in de fase "Offerte verzonden" staan. */
  async _candidates(cfg) {
    const [{ deals, included }, lookups] = await Promise.all([this.quoteService._getOpenDeals(false), this.quoteService._getLookups()]);
    const want = normName(cfg.phaseName);
    const phaseIds = [...lookups.phases.entries()].filter(([, name]) => normName(name) === want).map(([id]) => id);
    return { deals, included, phaseFound: phaseIds.length > 0, inPhase: deals.filter((d) => d.current_phase && phaseIds.includes(d.current_phase.id)) };
  }

  /** Eén ronde (vanuit de 5-minutenronde): nieuwe offertes inschrijven, stoppen waar nodig, mails versturen. */
  async runDue({ now = new Date(), force = false } = {}) {
    const cfg = await this.getConfig();
    if (!cfg.enabled) return { skipped: true, reason: 'uit' };
    if (!this.configured) return { skipped: true, reason: 'mailen niet ingesteld' };
    if (this.running) return { skipped: true, reason: 'ronde loopt al' };
    this.running = true;
    const stats = { at: now.toISOString(), enrolled: 0, baseline: 0, nomatch: 0, stopped: 0, sent: 0, failed: 0, errors: [] };
    try {
      const { deals, inPhase, phaseFound } = await this._candidates(cfg);
      if (!phaseFound) throw new Error(`dealfase "${cfg.phaseName}" niet gevonden in Teamleader`);
      const openIds = new Set(deals.map((d) => d.id));
      const rows = (await this.pool.query('SELECT * FROM quote_funnel')).rows;
      const byDeal = new Map(rows.map((r) => [r.deal_id, r]));

      // 1. eerste ronde ooit: wat al in de fase staat, kreeg de mails van de oude funnel
      if (!rows.length) {
        for (const d of inPhase) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(`INSERT INTO quote_funnel (deal_id, status, deal_title, stop_reason) VALUES ($1,'baseline',$2,'stond al in de fase bij het aanzetten') ON CONFLICT DO NOTHING`, [d.id, d.title || null]);
          stats.baseline += 1;
        }
        console.log(`[offertemails] eerste ronde: ${stats.baseline} bestaande offertes genoteerd (geen mail)`);
        this.lastOkAt = new Date(now.getTime());
        return stats;
      }

      // 2. actieve reeksen van deals die niet meer open zijn: meteen stoppen (gewonnen/verloren)
      for (const r of rows.filter((x) => x.status === 'active' && !openIds.has(x.deal_id))) {
        // eslint-disable-next-line no-await-in-loop
        const reason = await this._closedReason(r.deal_id);
        if (reason) { await this._stop(r.deal_id, reason); stats.stopped += 1; } // eslint-disable-line no-await-in-loop
      }

      // 2b. lopende reeksen van dienst-offertes: reiniging -> verder in de reinigingsreeks, andere (onderhoud ...) stoppen
      const words = (cfg.skipTitleWords || DEFAULTS.skipTitleWords).map((w) => String(w).trim().toLowerCase()).filter(Boolean);
      for (const d of inPhase) {
        const r = byDeal.get(d.id), t = String(d.title || '').toLowerCase();
        if (!r || r.status !== 'active') continue;
        if (CLEANING_RE.test(t)) {
          if (!/reinig|kuis/.test(r.funnel_key || '')) {
            await this.pool.query(`UPDATE quote_funnel SET funnel_key = $2 WHERE deal_id = $1 AND status = 'active'`, [d.id, CLEANING_KEY]); // eslint-disable-line no-await-in-loop
            console.log(`[offertemails] deal ${d.id}: reeks ${r.funnel_key} -> ${CLEANING_KEY} (reiniging in de titel)`);
            r.funnel_key = CLEANING_KEY;
          }
          continue;
        }
        const w = words.find((x) => t.includes(x));
        if (w) { await this._stop(d.id, `dienst-offerte ("${w}" in de titel)`); r.status = 'stopped'; stats.stopped += 1; } // eslint-disable-line no-await-in-loop
      }

      // 3. nieuwe offertes in de fase inschrijven (+ 'nomatch' af en toe opnieuw bekijken)
      const fresh = inPhase.filter((d) => {
        const r = byDeal.get(d.id);
        if (!r) return true;
        return r.status === 'nomatch' && Date.now() - new Date(r.checked_at).getTime() > NOMATCH_RECHECK_MS
          && Date.now() - new Date(r.created_at).getTime() < NOMATCH_GIVE_UP_DAYS * 864e5;
      }).slice(0, ENROL_MAX_PER_RUN);
      if (fresh.length) {
        const field = await this._getField(cfg).catch((e) => { stats.errors.push(`dealveld: ${e.message}`); return null; });
        for (const d of fresh) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const res = await this._enrol(d.id, field, cfg, now);
            if (res === 'active') stats.enrolled += 1; else stats.nomatch += 1;
          } catch (e) { stats.errors.push(`inschrijven ${d.id}: ${e.message}`); }
        }
      }

      // 4. mails die aan de beurt zijn
      if (force || inSendHours(now)) {
        const due = (await this.pool.query(`SELECT * FROM quote_funnel WHERE status = 'active' ORDER BY enrolled_at`)).rows
          .filter((r) => isDue(r, cfg, now)).slice(0, SEND_MAX_PER_RUN);
        for (const r of due) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const out = await this._sendStep(r, cfg);
            if (out === 'sent') stats.sent += 1; else if (out === 'stopped') stats.stopped += 1;
          } catch (e) { stats.failed += 1; stats.errors.push(`mail ${r.deal_id}: ${e.message}`); }
        }
      }
      this.lastOkAt = new Date(now.getTime());
      if (stats.enrolled || stats.sent || stats.stopped || stats.errors.length) {
        console.log(`[offertemails] ${stats.enrolled} ingeschreven, ${stats.sent} verstuurd, ${stats.stopped} gestopt${stats.errors.length ? ` · fouten: ${stats.errors.slice(0, 3).join(' | ')}` : ''}`);
      }
      return stats;
    } catch (e) {
      stats.errors.push(e.message);
      console.warn('[offertemails] ronde mislukt:', e.message);
      return stats;
    } finally {
      this.running = false;
      this.lastRun = stats;
    }
  }

  /**
   * Gezondheidscontrole voor cron-job.org (/health/offertemails). Geen klantgegevens in het antwoord.
   * ok=false (HTTP 503) bij: geen geslaagde ronde in 60 min, Microsoft 365 weigert, dealfase/-veld niet
   * gevonden, mislukte mails in de laatste 24 u, of een mail die al > 1 dag over tijd is.
   */
  async health({ now = new Date() } = {}) {
    const cfg = await this.getConfig();
    if (!cfg.enabled) return { ok: true, status: 'uit', problems: [] };
    const problems = [];
    if (!this.configured) problems.push('Microsoft 365-koppeling ontbreekt');
    else {
      try { await this.mailService.mailer._getToken(); } catch (e) { problems.push(`Microsoft 365 weigert: ${String(e.message).slice(0, 120)}`); }
    }
    const upMin = (now.getTime() - this.startedAt) / 60000;
    if (!this.lastOkAt) {
      if (upMin > 20) problems.push(`geen geslaagde ronde sinds de herstart (${Math.round(upMin)} min)`);
    } else {
      const ago = (now.getTime() - this.lastOkAt.getTime()) / 60000;
      if (ago > 60) problems.push(`laatste geslaagde ronde ${Math.round(ago)} min geleden`);
    }
    const errs = (this.lastRun && this.lastRun.errors) || [];
    for (const e of errs) if (/dealfase|dealveld|niet gevonden/i.test(e)) problems.push(e);
    const field = await this._getField(cfg).catch(() => null);
    if (!field) problems.push(`dealveld "${cfg.fieldName}" niet gevonden in Teamleader`);
    const failed = (await this.pool.query(`SELECT COUNT(*)::int AS n FROM quote_funnel_mails WHERE status = 'failed' AND sent_at > now() - interval '24 hours'`)).rows[0].n;
    if (failed) problems.push(`${failed} mail(s) mislukt in de laatste 24 u`);
    const active = (await this.pool.query(`SELECT * FROM quote_funnel WHERE status = 'active'`)).rows;
    const late = active.filter((r) => {
      const step = Number(r.next_step) || 1;
      if (step > STEPS.length) return false;
      const due = new Date(r.enrolled_at).getTime() + cfg.delays[step - 1] * 864e5;
      // over tijd = meer dan een volledige verzenddag (11 verzenduren) voorbij zonder dat de mail vertrok;
      // nachten en zondagen tellen niet mee (dan wordt er bewust niet gemaild)
      return due < now.getTime() && sendHoursBetween(due, now.getTime()) > 11;
    }).length;
    if (late) problems.push(`${late} mail(s) al meer dan een dag over tijd`);
    const dead = (await this.pool.query(`SELECT COUNT(*)::int AS n FROM quote_funnel WHERE status = 'failed'`)).rows[0].n;
    return {
      ok: problems.length === 0,
      status: problems.length ? 'probleem' : 'ok',
      problems,
      lastOkAt: this.lastOkAt ? this.lastOkAt.toISOString() : null,
      active: active.length,
      failedSeries: dead,
    };
  }

  async _closedReason(dealId) {
    const deal = (await this.client.call('deals.info', { id: dealId })).data || {};
    if (deal.status === 'won') return 'besteld (deal gewonnen)';
    if (deal.status === 'lost') return 'deal verloren';
    return null;
  }

  async _enrol(dealId, field, cfg, now) {
    const deal = (await this.client.call('deals.info', { id: dealId })).data || {};
    const m = matchFunnel(deal, field, cfg);
    if (!m.key) {
      await this.pool.query(
        `INSERT INTO quote_funnel (deal_id, status, deal_title, stop_reason, checked_at) VALUES ($1,'nomatch',$2,$3, now())
         ON CONFLICT (deal_id) DO UPDATE SET deal_title = EXCLUDED.deal_title, stop_reason = EXCLUDED.stop_reason, checked_at = now()`,
        [dealId, deal.title || null, m.reason]);
      return 'nomatch';
    }
    const rcpt = await this.mailService._recipient(dealId);
    await this.pool.query(
      `INSERT INTO quote_funnel (deal_id, funnel_key, status, deal_title, customer_name, to_email, enrolled_at, next_step, checked_at, stop_reason)
       VALUES ($1,$2,'active',$3,$4,$5,$6,1, now(), NULL)
       ON CONFLICT (deal_id) DO UPDATE SET funnel_key = EXCLUDED.funnel_key, status = 'active', deal_title = EXCLUDED.deal_title,
         customer_name = EXCLUDED.customer_name, to_email = EXCLUDED.to_email, enrolled_at = EXCLUDED.enrolled_at, next_step = 1,
         checked_at = now(), stop_reason = NULL`,
      [dealId, m.key, deal.title || null, rcpt.klant || null, (rcpt.emails || []).join(', ') || null, now.toISOString()]);
    console.log(`[offertemails] deal ${dealId} ingeschreven in reeks ${m.key} (via ${m.via})`);
    return 'active';
  }

  async _stop(dealId, reason, author = null) {
    const r = await this.pool.query(
      `UPDATE quote_funnel SET status = 'stopped', stop_reason = $2, stopped_at = now(), stopped_by = $3 WHERE deal_id = $1 AND status = 'active' RETURNING deal_id`,
      [dealId, String(reason).slice(0, 200), author]);
    if (r.rows.length) console.log(`[offertemails] reeks deal ${dealId} gestopt: ${reason}`);
    return r.rows.length > 0;
  }

  /** Antwoordde de klant sinds het inschrijven? (meegelezen mailbox, log van de offerte-opvolging) */
  async _repliedSince(dealId, since) {
    const r = await this.pool.query(
      `SELECT 1 FROM quote_followup_log WHERE deal_id = $1 AND created_at > $2 AND extra->'mail'->>'direction' = 'in' LIMIT 1`,
      [dealId, since]).catch(() => ({ rows: [] }));
    return r.rows.length > 0;
  }

  async _sendStep(row, cfg) {
    const step = Number(row.next_step) || 1;
    if (await this._repliedSince(row.deal_id, row.enrolled_at)) { await this._stop(row.deal_id, 'klant antwoordde'); return 'stopped'; }
    // vlak voor het versturen: deal + adres vers uit Teamleader
    const rcpt = await this.mailService._recipient(row.deal_id);
    const status = rcpt.deal && rcpt.deal.status;
    if (status === 'won') { await this._stop(row.deal_id, 'besteld (deal gewonnen)'); return 'stopped'; }
    if (status && status !== 'open') { await this._stop(row.deal_id, 'deal verloren'); return 'stopped'; }
    const tpl = resolveTemplate(cfg, row.funnel_key, step);
    const advance = async () => this.pool.query(
      `UPDATE quote_funnel SET next_step = $2, attempts = 0, last_error = NULL, status = CASE WHEN $2 > 3 THEN 'done' ELSE status END WHERE deal_id = $1`,
      [row.deal_id, step + 1]);
    if (!tpl.enabled) { await advance(); return 'skipped'; }
    const to = (rcpt.emails || []).filter((a) => EMAIL_RE.test(a)).slice(0, 3);
    if (!to.length) { await this._stop(row.deal_id, 'geen e-mailadres bij de klant'); return 'stopped'; }
    const vars = { aanspreking: rcpt.aanspreking, voornaam: rcpt.voornaam, klant: rcpt.klant, offerte: (rcpt.deal && rcpt.deal.title) || row.deal_title };
    const subject = render(tpl.subject, vars);
    const body = `${render(tpl.body, vars)}\n\n${FOOTER}`;
    const missing = [...new Set([...T.missingFields(subject), ...T.missingFields(body)])];
    if (missing.length) { await this._stop(row.deal_id, `niet in te vullen: ${missing.join(', ')}`); return 'stopped'; }
    const bcc = await bccFor(this.mailService);
    const log = (st, err) => this.pool.query(
      'INSERT INTO quote_funnel_mails (deal_id, funnel_key, step, to_email, subject, status, error) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [row.deal_id, row.funnel_key, step, to.join(', '), subject, st, err]);
    try {
      await this.mailService.mailer.send({ to, bcc, subject, ...(await this.mailService._compose(body)) });
    } catch (err) {
      await log('failed', String(err.message).slice(0, 500));
      const attempts = (Number(row.attempts) || 0) + 1;
      await this.pool.query(
        `UPDATE quote_funnel SET attempts = $2, last_error = $3, status = CASE WHEN $2 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE status END WHERE deal_id = $1`,
        [row.deal_id, attempts, String(err.message).slice(0, 300)]);
      throw err;
    }
    await log('sent', null);
    await this.pool.query('UPDATE quote_funnel SET to_email = $2, customer_name = COALESCE($3, customer_name) WHERE deal_id = $1', [row.deal_id, to.join(', '), rcpt.klant || null]);
    await advance();
    return 'sent';
  }

  /** Antwoord van een klant in de infobox: elke actieve reeks naar dat adres stopt. */
  async stopForReply(address) {
    const a = String(address || '').trim().toLowerCase();
    if (!a) return 0;
    const r = await this.pool.query(`SELECT deal_id, to_email FROM quote_funnel WHERE status = 'active'`).catch(() => ({ rows: [] }));
    let n = 0;
    for (const row of r.rows) {
      if (String(row.to_email || '').toLowerCase().split(/[;,]\s*/).includes(a)) {
        // eslint-disable-next-line no-await-in-loop
        if (await this._stop(row.deal_id, 'klant antwoordde')) n += 1;
      }
    }
    return n;
  }

  /** Is deze verzonden mail een mail van de reeks? (zodat de meegelezen mailbox ze niet als opvolging telt) */
  async isFunnelMail(addresses, subject) {
    const r = await this.pool.query(
      `SELECT to_email FROM quote_funnel_mails WHERE status = 'sent' AND subject = $1 AND sent_at > now() - interval '3 days'`,
      [String(subject || '')]).catch(() => ({ rows: [] }));
    const set = new Set((addresses || []).map((x) => String(x).toLowerCase()));
    return r.rows.some((x) => String(x.to_email || '').toLowerCase().split(/[;,]\s*/).some((e) => set.has(e)));
  }

  async stopManually(dealId, author) {
    const ok = await this._stop(dealId, 'handmatig gestopt', author);
    if (!ok) throw Object.assign(new Error('Er loopt geen mailreeks voor deze offerte.'), { status: 404 });
    return { ok: true };
  }

  /** Per deal: stand van de reeks (voor de lijst Offerte-opvolging). */
  async byDeal() {
    const cfg = await this.getConfig().catch(() => null);
    const r = await this.pool.query(`SELECT deal_id, funnel_key, status, next_step, enrolled_at, stop_reason FROM quote_funnel WHERE status IN ('active','stopped','done','failed')`).catch(() => ({ rows: [] }));
    const map = new Map();
    for (const x of r.rows) {
      const step = Number(x.next_step) || 1;
      const nextAt = x.status === 'active' && cfg && step <= 3 ? new Date(new Date(x.enrolled_at).getTime() + cfg.delays[step - 1] * 864e5).toISOString() : null;
      map.set(x.deal_id, { funnel: x.funnel_key, status: x.status, sent: Math.min(step - 1, 3), nextAt, reason: x.stop_reason || null, enabled: !!(cfg && cfg.enabled) });
    }
    return map;
  }

  /** Overzicht voor Instellingen: instellingen, teksten, reeksen die lopen of recent stopten. */
  /** Reeksen = keuzewaarden van het veld (+ gekende waarden die al gebruikt worden of een eigen tekst hebben). */
  _funnelList(cfg, field, usedKeys = []) {
    const list = new Map();
    for (const o of (field && field.options) || []) list.set(o.key, { key: o.key, label: o.label, inField: true });
    const extra = [...usedKeys, ...Object.keys(FUNNEL_TEXTS).filter((k) => k === CLEANING_KEY), ...Object.keys(cfg.templates).map((k) => k.split(':')[0]).filter((k) => k !== 'default')];
    for (const k of extra) if (k && !list.has(k)) list.set(k, { key: k, label: (KNOWN.find((x) => x.key === k) || {}).label || k, inField: false });
    return [...list.values()].map((f) => ({ ...f, off: cfg.off.includes(f.key) }));
  }

  async overview({ refreshField = false } = {}) {
    const cfg = await this.getConfig();
    let field = null; let fieldError = null;
    try { field = await this._getField(cfg, { refresh: refreshField }); } catch (e) { fieldError = e.message; }
    const rows = (await this.pool.query(
      `SELECT f.*, (SELECT json_agg(json_build_object('step', m.step, 'status', m.status, 'at', m.sent_at, 'error', m.error) ORDER BY m.sent_at)
         FROM quote_funnel_mails m WHERE m.deal_id = f.deal_id) AS mails
       FROM quote_funnel f
       WHERE f.status IN ('active','failed','nomatch') OR COALESCE(f.stopped_at, f.enrolled_at, f.created_at) > now() - interval '45 days'
       ORDER BY COALESCE(f.enrolled_at, f.created_at) DESC LIMIT 300`)).rows
      .filter((x) => x.status !== 'baseline');
    const counts = (await this.pool.query('SELECT status, COUNT(*)::int AS n FROM quote_funnel GROUP BY status')).rows;
    return {
      configured: this.configured,
      from: this.mailService && this.mailService.mailer ? this.mailService.mailer.from : null,
      config: { enabled: cfg.enabled, phaseName: cfg.phaseName, fieldName: cfg.fieldName, titleFallback: cfg.titleFallback, off: cfg.off, skipTitleWords: cfg.skipTitleWords, delays: cfg.delays, activatedAt: cfg.activatedAt },
      field: field ? { found: true, label: field.label, type: field.type, options: field.options.length } : { found: false, error: fieldError, diag: this._fieldDiag || null },
      templates: cfg.templates,
      defaults: DEFAULT_TEMPLATES,
      funnelDefaults: FUNNEL_TEXTS,
      funnels: this._funnelList(cfg, field, rows.map((r) => r.funnel_key).filter(Boolean)),
      placeholders: PLACEHOLDERS,
      footer: FOOTER,
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      rows,
      lastRun: this.lastRun,
    };
  }

  /** Controle vóór het aanzetten: welke offertes staan in de fase en in welke reeks zouden ze komen? Verstuurt niets. */
  async preview() {
    const cfg = await this.getConfig();
    const { inPhase, phaseFound, included } = await this._candidates(cfg);
    const known = new Map((await this.pool.query('SELECT deal_id, status FROM quote_funnel')).rows.map((r) => [r.deal_id, r.status]));
    const field = await this._getField(cfg).catch(() => null);
    const { customerNameOf } = require('./quoteViewMail');
    return {
      phaseFound,
      phaseName: cfg.phaseName,
      total: inPhase.length,
      items: inPhase.slice(0, 200).map((d) => {
        const m = matchFunnel({ title: d.title, custom_fields: d.custom_fields }, field, cfg);
        return {
          dealId: d.id, title: d.title, customer: customerNameOf(d, included),
          funnel: m.key, via: m.via || null,
          reason: m.key ? null : `${m.reason} — wordt bij het inschrijven opnieuw nagekeken`,
          known: known.get(d.id) || null,
        };
      }),
    };
  }

  /** Alles wat nu in de fase staat als 'al gemaild' noteren (stuurt niets). */
  async prime() {
    const cfg = await this.getConfig();
    const { inPhase, phaseFound } = await this._candidates(cfg);
    if (!phaseFound) throw Object.assign(new Error(`Dealfase "${cfg.phaseName}" niet gevonden in Teamleader.`), { status: 400 });
    let n = 0;
    for (const d of inPhase) {
      // eslint-disable-next-line no-await-in-loop
      const r = await this.pool.query(`INSERT INTO quote_funnel (deal_id, status, deal_title, stop_reason) VALUES ($1,'baseline',$2,'als al gemaild genoteerd') ON CONFLICT DO NOTHING RETURNING deal_id`, [d.id, d.title || null]);
      n += r.rows.length;
    }
    return { primed: n, total: inPhase.length };
  }

  /** Proefmail van een reeks + stap naar een eigen adres (met voorbeeldgegevens). */
  async sendTest({ to, funnel, step }) {
    const addr = String(to || '').trim();
    if (!EMAIL_RE.test(addr)) throw Object.assign(new Error('Ongeldig e-mailadres.'), { status: 400 });
    if (!this.configured) throw Object.assign(new Error('Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).'), { status: 400 });
    const cfg = await this.getConfig();
    const st = intIn(step, 1, 3, 1);
    const key = funnel && funnel !== 'default' ? keyOf(funnel) : 'default';
    const tpl = resolveTemplate(cfg, key, st);
    const vars = { aanspreking: 'Beste Jan', voornaam: 'Jan', klant: 'Jan Peeters', offerte: key === 'default' ? 'Thuisbatterij' : ((KNOWN.find((x) => x.key === key) || {}).label || key) };
    await this.mailService.mailer.send({ to: [addr], subject: `[TEST] ${render(tpl.subject, vars)}`, ...(await this.mailService._compose(`${render(tpl.body, vars)}\n\n${FOOTER}`)) });
    return { sent: true, to: addr };
  }
}

async function bccFor(mailService) {
  const CustomerMailService = require('../mail/customerMailService');
  return CustomerMailService.bccList(await mailService.getSettings());
}

module.exports = { sendHoursBetween, QuoteFunnelService, matchFunnel, keyOf, isDue, inSendHours, render, resolveTemplate, KNOWN, DEFAULT_TEMPLATES, FOOTER };
