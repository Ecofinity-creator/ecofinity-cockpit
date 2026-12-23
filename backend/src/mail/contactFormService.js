/**
 * Contactformulieren van de website (info@ecofinity.eu) -> nieuwe klant in Teamleader.
 *
 * Elke ronde (planner, 5 min) bekijkt de cockpit in Postvak IN van de infobox de mails van het
 * websiteformulier (afzender noreply@ecofinity.eu, met een tabel Naam / Telefoonnummer / Email / Straat / …).
 *
 *   - Klant nog NIET in Teamleader (geen contact of bedrijf met hetzelfde e-mailadres of gsm-/telefoonnummer)
 *       -> contact aanmaken met alle gegevens uit het formulier (naam, e-mail, telefoon, adres, werfadres,
 *          technieken + bericht in de opmerkingen, tag "Website lead")
 *       -> mail naar de map "Verwerkt" onder Postvak IN.
 *   - Klant bestaat al -> niets aanmaken, mail blijft in Postvak IN (iemand bekijkt ze), lijstje in Instellingen.
 *   - Formulier niet leesbaar (geen naam of geen e-mail/telefoon) -> blijft staan, lijstje in Instellingen.
 *
 * Koppeling enkel op e-mail en telefoon, NOOIT op naam (bv. zoon met dezelfde familienaam als een klant).
 * Modus (Instellingen → Klantmails): 'preview' (standaard: enkel tonen), 'on', 'off'.
 * Recht nodig: Application Mail.ReadWrite op info@ (RBAC for Applications, zie README).
 */
const SETTINGS_KEY = 'contact_forms';
const FOLDER_NAME = 'Verwerkt';
const LOOKBACK_DAYS = 30;
const MAX_PER_RUN = 25;
const LEAD_TAG = 'Website lead';
const DEFAULT_SENDERS = ['noreply@ecofinity.eu'];

const norm = (s) => String(s || '').trim().toLowerCase();
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/* ---------------- formulier lezen ---------------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return ENTITIES[e.toLowerCase()] != null ? ENTITIES[e.toLowerCase()] : m;
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Label -> veld. Volgorde telt: specifieke (werf…) vóór algemene. */
const FIELDS = [
  [/^checkbox werfadres|werfadres ?= ?contactadres|zelfde.*adres/, 'sameAddress'],
  [/werf.*(straat)/, 'siteStreet'], [/werf.*(nummer|nr)/, 'siteNumber'], [/werf.*(postcode)/, 'sitePostal'], [/werf.*(stad|gemeente|plaats)/, 'siteCity'],
  [/^voornaam$/, 'firstName'], [/^(achternaam|familienaam)$/, 'lastName'], [/^(naam|volledige naam|naam en voornaam)$/, 'name'],
  [/^(telefoon|telefoonnummer|gsm|gsm nummer|tel)$/, 'phone'],
  [/^(e ?mail|e ?mailadres)$/, 'email'],
  [/^(straat|straatnaam|adres)$/, 'street'], [/^(nummer|huisnummer|nr)$/, 'number'], [/^bus$/, 'box'],
  [/^postcode$/, 'postal'], [/^(stad|gemeente|stad gemeente|plaats|woonplaats)$/, 'city'],
  [/^(technieken|techniek|interesse|product)/, 'techniques'],
  [/^(bericht|vraag|opmerking|boodschap)/, 'message'],
  [/^verwijzer$/, 'referrer'],
];
const fieldFor = (label) => { const l = fold(label); const hit = FIELDS.find(([re]) => re.test(l)); return hit ? hit[1] : null; };

/** Velden uit de HTML-tabel van het formulier (pure functie). Valt terug op "Label: waarde"-regels. */
function parseContactForm(html) {
  const out = {};
  const rows = String(html || '').match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const row of rows) {
    const cells = (row.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || []).map(htmlToText);
    if (cells.length < 2) continue;
    const key = fieldFor(cells[0]);
    if (key && !out[key] && cells[1]) out[key] = cells.slice(1).join('\n').trim();
  }
  if (!rows.length) {
    for (const line of htmlToText(html).split('\n')) {
      const m = line.match(/^([^:\t]{2,40})[:\t]\s*(.+)$/);
      if (!m) continue;
      const key = fieldFor(m[1]);
      if (key && !out[key]) out[key] = m[2].trim();
    }
  }
  if (out.email) out.email = norm((out.email.match(/[^\s<>()"']+@[^\s<>()"']+\.[a-z]{2,}/i) || [''])[0]);
  if (out.message) out.message = out.message.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/** Voornaam / familienaam: "Bart Vander Schelden" -> Bart + Vander Schelden. */
function splitName(f) {
  if (f.firstName || f.lastName) return { first: (f.firstName || '').trim(), last: (f.lastName || f.firstName || '').trim() };
  const parts = String(f.name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first: '', last: parts[0] || '' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

/** Enkel cijfers, Belgisch nationaal formaat (0499 17 20 30 = +32 499 17 20 30). */
function phoneKey(p) {
  let d = String(p || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('32')) d = `0${d.slice(2)}`;
  d = d.replace(/^0+/, '0');
  return d.length >= 8 ? d : '';
}

const isSame = (v) => /zelfde|is het zelfde|identiek|ja|yes|same/i.test(String(v || '')) && !/niet|geen|anders/i.test(String(v || ''));

/** Teamleader contacts.add-gegevens uit het formulier (pure functie). */
function buildContact(f, { receivedAt, tag = LEAD_TAG } = {}) {
  const { first, last } = splitName(f);
  const contact = { first_name: first || undefined, last_name: last, language: 'nl' };
  if (f.email) contact.emails = [{ type: 'primary', email: f.email }];
  const pk = phoneKey(f.phone);
  if (f.phone) contact.telephones = [{ type: /^04/.test(pk) ? 'mobile' : 'phone', number: String(f.phone).trim() }];
  const line1 = (street, nr, box) => [street, [nr, box ? `bus ${box}` : ''].filter(Boolean).join(' ')].filter(Boolean).join(' ').trim();
  const addresses = [];
  if (f.street || f.postal || f.city) {
    addresses.push({ type: 'primary', address: { line_1: line1(f.street, f.number, f.box) || undefined, postal_code: f.postal || undefined, city: f.city || undefined, country: 'BE' } });
  }
  const hasSite = f.siteStreet || f.sitePostal || f.siteCity;
  if (hasSite && !isSame(f.sameAddress)) {
    addresses.push({ type: 'delivery', address: { line_1: line1(f.siteStreet, f.siteNumber) || undefined, postal_code: f.sitePostal || undefined, city: f.siteCity || undefined, country: 'BE' } });
  }
  if (addresses.length) contact.addresses = addresses;
  const day = receivedAt ? new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(receivedAt)) : '';
  const remarks = [
    `Aangemaakt via contactformulier website${day ? ` (${day})` : ''}.`,
    f.techniques ? `Technieken: ${f.techniques}` : '',
    hasSite && !isSame(f.sameAddress) ? `Werfadres: ${line1(f.siteStreet, f.siteNumber)}, ${[f.sitePostal, f.siteCity].filter(Boolean).join(' ')}` : '',
    f.message ? `Bericht:\n${f.message}` : '',
  ].filter(Boolean).join('\n');
  contact.remarks = remarks.slice(0, 4000);
  if (tag) contact.tags = [tag];
  // lege velden niet meesturen
  for (const a of contact.addresses || []) for (const k of Object.keys(a.address)) if (a.address[k] === undefined) delete a.address[k];
  if (contact.first_name === undefined) delete contact.first_name;
  return contact;
}

/* ---------------- service ---------------- */

class ContactFormService {
  /**
   * graph: GraphClient (request(method, path, body)); client: Teamleader-client (call(endpoint, body)).
   */
  constructor({ graph, client, pool, mailbox, senders = DEFAULT_SENDERS, folderName = FOLDER_NAME }) {
    this.graph = graph; this.client = client; this.pool = pool;
    this.mailbox = norm(mailbox);
    this.senders = senders.map(norm);
    this.folderName = folderName;
    this._running = false;
    this._folderId = null;
    this.lastRun = null;
  }

  get configured() { return !!(this.mailbox && this.graph && this.graph.configured && this.client); }

  _u(p) { return `/users/${encodeURIComponent(this.mailbox)}${p}`; }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    return { mode: ['on', 'off', 'preview'].includes(v.mode) ? v.mode : 'preview' };
  }

  async saveSettings({ mode }) {
    if (!['on', 'off', 'preview'].includes(mode)) throw Object.assign(new Error('Ongeldige modus.'), { status: 400 });
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify({ mode })]);
    return { mode };
  }

  /** Map "Verwerkt" onder Postvak IN (aangemaakt als ze nog niet bestaat). */
  async _targetFolder() {
    if (this._folderId) return this._folderId;
    const j = await this.graph.request('GET', this._u('/mailFolders/inbox/childFolders?$top=250&$select=id,displayName'));
    const hit = ((j && j.value) || []).find((f) => fold(f.displayName) === fold(this.folderName));
    if (hit) { this._folderId = hit.id; return hit.id; }
    const made = await this.graph.request('POST', this._u('/mailFolders/inbox/childFolders'), { displayName: this.folderName });
    this._folderId = made.id;
    return made.id;
  }

  /** Formuliermails in Postvak IN (laatste LOOKBACK_DAYS dagen), met HTML-inhoud. */
  async _formMails() {
    const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString();
    const out = [];
    for (const s of this.senders) {
      const filter = encodeURIComponent(`from/emailAddress/address eq '${s.replace(/'/g, "''")}' and receivedDateTime ge ${since}`);
      let url = this._u(`/mailFolders/inbox/messages?$filter=${filter}&$select=id,internetMessageId,subject,receivedDateTime,body,from&$top=50`);
      for (let page = 0; page < 5 && url; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const j = await this.graph.request('GET', url);
        out.push(...((j && j.value) || []));
        url = j && j['@odata.nextLink'];
      }
    }
    return out.sort((a, b) => String(a.receivedDateTime).localeCompare(String(b.receivedDateTime)));
  }

  /** Bestaande klant(en) in Teamleader met hetzelfde e-mailadres of telefoonnummer. */
  async _existing(f) {
    const hits = [];
    const pk = phoneKey(f.phone);
    const check = (type) => (c) => {
      const emails = (c.emails || []).map((e) => norm(e.email));
      const phones = (c.telephones || []).map((t) => phoneKey(t.number)).filter(Boolean);
      if ((f.email && emails.includes(f.email)) || (pk && phones.includes(pk))) {
        hits.push({ type, id: c.id, name: type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' ') });
      }
    };
    const terms = [f.email, pk && pk.length >= 9 ? pk : null].filter(Boolean);
    for (const term of terms) {
      for (const [endpoint, type] of [['contacts.list', 'contact'], ['companies.list', 'company']]) {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.client.call(endpoint, { filter: { term }, page: { size: 20, number: 1 } });
        (r.data || []).forEach(check(type));
      }
    }
    const seen = new Set();
    return hits.filter((h) => (seen.has(h.id) ? false : seen.add(h.id)));
  }

  async _record(key, m, f, status, extra = {}) {
    await this.pool.query(
      `INSERT INTO contact_form_mails (message_key, received_at, name, email, phone, status, detail, contact_id, moved_at, fields, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (message_key) DO UPDATE SET status = EXCLUDED.status, detail = EXCLUDED.detail,
         fields = COALESCE(EXCLUDED.fields, contact_form_mails.fields),
         contact_id = COALESCE(EXCLUDED.contact_id, contact_form_mails.contact_id),
         moved_at = COALESCE(EXCLUDED.moved_at, contact_form_mails.moved_at), updated_at = now()`,
      [key, m.receivedDateTime || null, (f && (f.name || [f.firstName, f.lastName].filter(Boolean).join(' '))) || null,
        (f && f.email) || null, (f && f.phone) || null, status, extra.detail || null, extra.contactId || null, extra.moved ? new Date().toISOString() : null,
        f && Object.keys(f).length ? JSON.stringify(f) : null]);
  }

  async _move(m) {
    const dest = await this._targetFolder();
    await this.graph.request('POST', this._u(`/messages/${encodeURIComponent(m.id)}/move`), { destinationId: dest });
  }

  async run() {
    if (!this.configured) return { skipped: true, reason: 'niet ingesteld' };
    if (this._running) return { skipped: true, reason: 'ronde loopt al' };
    const { mode } = await this.getSettings();
    if (mode === 'off') return { skipped: true, reason: 'uitgeschakeld' };
    this._running = true;
    const stats = { at: new Date().toISOString(), mode, mails: 0, created: 0, moved: 0, existing: 0, wouldCreate: 0, unreadable: 0, errors: [] };
    try {
      const mails = await this._formMails();
      stats.mails = mails.length;
      let done = 0;
      for (const m of mails) {
        if (done >= MAX_PER_RUN) break;
        const key = m.internetMessageId || m.id;
        // eslint-disable-next-line no-await-in-loop
        const prev = (await this.pool.query('SELECT status, contact_id, (fields IS NULL) AS no_fields FROM contact_form_mails WHERE message_key = $1', [key])).rows[0];
        // eerder gezien zonder bewaarde velden (vóór het openklappen bestond): velden aanvullen
        if (prev && prev.no_fields) {
          const pf = parseContactForm(m.body && m.body.content);
          // eslint-disable-next-line no-await-in-loop
          if (Object.keys(pf).length) await this.pool.query('UPDATE contact_form_mails SET fields = $2 WHERE message_key = $1', [key, JSON.stringify(pf)]).catch(() => {});
        }
        // bestaande klant / onleesbaar: blijft in Postvak IN, niet telkens opnieuw opzoeken
        if (prev && ['existing', 'unreadable', 'skipped'].includes(prev.status)) continue;
        // voorbeeldmodus: elk formulier maar één keer opzoeken
        if (prev && mode !== 'on' && /^preview/.test(prev.status)) continue;
        const f = parseContactForm(m.body && m.body.content);
        let createdId = null;
        try {
          // aangemaakt maar verplaatsen mislukte vorige keer: enkel opnieuw verplaatsen
          if (prev && prev.contact_id && prev.status === 'created') {
            if (mode === 'on') {
              // eslint-disable-next-line no-await-in-loop
              await this._move(m);
              // eslint-disable-next-line no-await-in-loop
              await this._record(key, m, f, 'created', { contactId: prev.contact_id, moved: true });
              stats.moved += 1;
            }
            continue;
          }
          if (!(f.name || f.lastName) || !(f.email || phoneKey(f.phone))) {
            stats.unreadable += 1;
            // eslint-disable-next-line no-await-in-loop
            await this._record(key, m, f, 'unreadable', { detail: 'Naam of e-mail/telefoon niet gevonden in het formulier.' });
            continue;
          }
          done += 1;
          // eslint-disable-next-line no-await-in-loop
          const existing = prev && prev.status === 'force' ? [] : await this._existing(f);
          if (existing.length) {
            stats.existing += 1;
            // eslint-disable-next-line no-await-in-loop
            await this._record(key, m, f, mode === 'on' ? 'existing' : 'preview-existing', {
              detail: `Bestaat al in Teamleader: ${existing.map((e) => e.name).join(', ')}`.slice(0, 300), contactId: existing[0].id,
            });
            continue;
          }
          if (mode !== 'on') {
            stats.wouldCreate += 1;
            // eslint-disable-next-line no-await-in-loop
            await this._record(key, m, f, 'preview', { detail: 'Nieuwe klant — zou aangemaakt worden.' });
            continue;
          }
          const body = buildContact(f, { receivedAt: m.receivedDateTime });
          // eslint-disable-next-line no-await-in-loop
          const res = await this.client.call('contacts.add', body);
          const contactId = res && res.data && res.data.id;
          if (!contactId) throw new Error('Teamleader gaf geen contact-id terug');
          createdId = contactId;
          stats.created += 1;
          // eerst bewaren (geen dubbele klant als het verplaatsen mislukt), dan verplaatsen
          // eslint-disable-next-line no-await-in-loop
          await this._record(key, m, f, 'created', { contactId, detail: 'Verplaatsen naar Verwerkt mislukt — volgende ronde opnieuw.' });
          // eslint-disable-next-line no-await-in-loop
          await this._move(m);
          // eslint-disable-next-line no-await-in-loop
          await this._record(key, m, f, 'created', { contactId, moved: true });
          stats.moved += 1;
          console.log(`[contactformulier] klant aangemaakt in Teamleader: ${body.first_name || ''} ${body.last_name} (${f.email || f.phone})`);
        } catch (e) {
          stats.errors.push(`${f.email || f.name || key}: ${e.message}`);
          // eslint-disable-next-line no-await-in-loop
          if (!createdId && !(prev && prev.status === 'created')) await this._record(key, m, f, 'error', { detail: e.message.slice(0, 300) }).catch(() => {});
        }
      }
      if (stats.created || stats.errors.length) console.log(`[contactformulier] ${stats.mails} formulier(en): ${stats.created} klant(en) aangemaakt, ${stats.moved} naar ${this.folderName}${stats.errors.length ? ` · fouten: ${stats.errors.slice(0, 3).join(' | ')}` : ''}`);
    } catch (e) {
      stats.errors.push(e.status === 403 ? `geen toegang tot ${this.mailbox} (recht Mail.ReadWrite ontbreekt?): ${e.message}` : e.message);
      console.warn('[contactformulier] ronde mislukt:', e.message);
    } finally { this._running = false; }
    this.lastRun = stats;
    return stats;
  }

  /** Bestaande klant: toch overslaan (uit de lijst) of toch nieuwe klant aanmaken. */
  async resolve(key, action) {
    const row = (await this.pool.query('SELECT * FROM contact_form_mails WHERE message_key = $1', [key])).rows[0];
    if (!row) throw Object.assign(new Error('Formulier niet gevonden.'), { status: 404 });
    if (action === 'skip') {
      await this.pool.query("UPDATE contact_form_mails SET status = 'skipped', updated_at = now() WHERE message_key = $1", [key]);
      return { ok: true };
    }
    if (action === 'create') {
      // bestaande klant volgens e-mail/telefoon, maar toch een nieuwe klant (bv. ander gezinslid)
      await this.pool.query("UPDATE contact_form_mails SET status = 'force', updated_at = now() WHERE message_key = $1", [key]);
      return this.run();
    }
    if (action === 'retry') {
      await this.pool.query('DELETE FROM contact_form_mails WHERE message_key = $1', [key]);
      return this.run();
    }
    throw Object.assign(new Error('Ongeldige actie.'), { status: 400 });
  }

  async overview() {
    const { mode } = await this.getSettings();
    const r = await this.pool.query(
      `SELECT message_key, received_at, name, email, phone, status, detail, contact_id, moved_at, fields FROM contact_form_mails
       WHERE status <> 'skipped' AND (status <> 'created' OR updated_at > now() - interval '30 days')
       ORDER BY received_at DESC NULLS LAST LIMIT 200`).catch(() => ({ rows: [] }));
    return { mailbox: this.mailbox, configured: this.configured, mode, folder: this.folderName, senders: this.senders, lastRun: this.lastRun, items: r.rows };
  }
}

module.exports = { ContactFormService, parseContactForm, buildContact, splitName, phoneKey, htmlToText };
