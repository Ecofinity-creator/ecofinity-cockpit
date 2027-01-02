/**
 * Facturatieoverzicht: facturen en creditnota's uit Teamleader bijhouden (tl_invoices) en samen met de aanvullingen van
 * Isabel en Steven tonen. Leest enkel uit Teamleader; aanpassingen in het overzicht blijven in de cockpit.
 */
const { buildLedger, offerRef, invoiceLines, fold, cleanNumber } = require('./ledger');

const { compactLines } = require('./invoiceMaterials');
const { parseExcel, excelLayer, compareExcel } = require('./ledgerImport');

const fail = (status, message) => Object.assign(new Error(message), { status });
const SINCE = '2023-01-01';
const RUN_EVERY_MS = 15 * 60 * 1000; const FULL_EVERY_MS = 24 * 60 * 60 * 1000;
const EDITORS_KEY = 'ledger_editors'; const DEFAULT_EDITORS = ['steven@ecofinity.eu', 'isabel@ecofinity.eu'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOME_RE = /^([dp]:[A-Za-z0-9-]{1,80}|m:\d{1,9})$/;
const ITEM_RE = /^([dp]:[A-Za-z0-9-]{1,80}|m:\d{1,9}|i:[A-Za-z0-9-]{1,64})$/;
const amt = (m) => (m && m.amount != null ? Number(m.amount) : null);
const day = (v) => (v ? String(v).slice(0, 10) : null);
const text = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
/** Bedrag zoals getypt: "1.234,56", "1234.56" of leeg (null). */
function amount(v) {
  if (v == null || String(v).trim() === '') return null;
  let s = String(v).replace(/[€\s]/g, ''); if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s); if (!Number.isFinite(n) || Math.abs(n) > 1e7) throw fail(400, 'Dat is geen geldig bedrag.'); return Math.round(n * 100) / 100;
}
function date(v) { if (!v) return null; if (!DATE_RE.test(String(v)) || Number.isNaN(Date.parse(v))) throw fail(400, 'Ongeldige datum.'); return String(v); }

class LedgerService {
  constructor({ pool, client }) { this.pool = pool; this.client = client; this._running = null; this._lastRun = 0; this._lastFull = 0; this.lastRun = null; }

  async _q(sql, p) { return (await this.pool.query(sql, p)).rows; }

  // ---------- rechten ----------
  async canEdit(user) {
    if (!user || !user.email) return false;
    const r = await this._q('SELECT value FROM settings WHERE key = $1', [EDITORS_KEY]);
    const list = r[0] && Array.isArray(r[0].value) ? r[0].value : DEFAULT_EDITORS;
    return list.map((x) => String(x).toLowerCase()).includes(String(user.email).toLowerCase());
  }

  async _assertEdit(user) { if (!(await this.canEdit(user))) throw fail(403, 'Enkel Isabel en Steven kunnen dit overzicht aanpassen.'); }

  // ---------- Teamleader ----------
  run({ force = false } = {}) {
    if (this._running) return this._running;
    if (!force && Date.now() - this._lastRun < RUN_EVERY_MS) return Promise.resolve({ skipped: true });
    this._running = this._sync().finally(() => { this._running = null; });
    return this._running;
  }

  async _pages(action, body, stop = null, max = 120) {
    const out = [];
    for (let page = 1; page <= max; page += 1) {
      const data = ((await this.client.call(action, { ...body, page: { size: 100, number: page } })) || {}).data || []; // eslint-disable-line no-await-in-loop
      out.push(...data); if (data.length < 100) return { rows: out, complete: true };
      if (stop && stop(data[data.length - 1])) return { rows: out, complete: true };
    }
    return { rows: out, complete: false };
  }

  async _save(kind, rows) {
    const credit = kind === 'creditnota'; const seen = new Map();
    for (const i of rows) if (i && i.id) seen.set(i.id, i);
    const list = [...seen.values()].map((i) => { const c = (i.invoicee && i.invoicee.customer) || {}; const t = i.total || {};
      return { id: i.id, kind, number: (credit ? i.credit_note_number : i.invoice_number) || null, status: i.status || null, invoice_date: day(credit ? i.credit_note_date : i.invoice_date), excl: amt(t.tax_exclusive) || 0, incl: amt(t.tax_inclusive),
        customer_id: c.id || null, customer_type: c.type || null, customer_name: (i.invoicee && i.invoicee.name) || null, project_ref: (i.project && i.project.id) || null, deal_ref: (i.deal && i.deal.id) || null, invoice_ref: (i.invoice && i.invoice.id) || null, web_url: i.web_url || null, tl_updated: i.updated_at || null }; });
    for (let n = 0; n < list.length; n += 500) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO tl_invoices (id, kind, number, status, invoice_date, excl, incl, customer_id, customer_type, customer_name, project_ref, deal_ref, invoice_ref, web_url, tl_updated, seen_at)
        SELECT id, kind, number, status, invoice_date, excl, incl, customer_id, customer_type, customer_name, project_ref, deal_ref, invoice_ref, web_url, tl_updated, now()
          FROM jsonb_to_recordset($1::jsonb) AS x(id text, kind text, number text, status text, invoice_date date, excl numeric, incl numeric, customer_id text, customer_type text, customer_name text, project_ref text, deal_ref text, invoice_ref text, web_url text, tl_updated text)
        ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, status = EXCLUDED.status, invoice_date = EXCLUDED.invoice_date, excl = EXCLUDED.excl, incl = EXCLUDED.incl, step = CASE WHEN tl_invoices.excl = EXCLUDED.excl THEN tl_invoices.step END,
          lines_at = CASE WHEN tl_invoices.excl = EXCLUDED.excl AND tl_invoices.tl_updated IS NOT DISTINCT FROM EXCLUDED.tl_updated THEN tl_invoices.lines_at END, tl_updated = EXCLUDED.tl_updated, customer_id = EXCLUDED.customer_id, customer_type = EXCLUDED.customer_type,
          customer_name = EXCLUDED.customer_name, project_ref = EXCLUDED.project_ref, deal_ref = EXCLUDED.deal_ref, invoice_ref = EXCLUDED.invoice_ref, web_url = COALESCE(EXCLUDED.web_url, tl_invoices.web_url), seen_at = now()`, [JSON.stringify(list.slice(n, n + 500))]);
    }
    return [...seen.keys()];
  }

  async _sync() {
    const started = Date.now(); const full = !this._lastFull || started - this._lastFull > FULL_EVERY_MS; const stats = { at: new Date(started).toISOString(), full, invoices: 0, error: null };
    this._lastRun = started;
    try {
      // concepten altijd volledig: enkel zo merken we dat er een gewist of geboekt is
      const drafts = await this._pages('invoices.list', { filter: { status: ['draft'] } }, null, 30);
      const draftIds = await this._save('factuur', drafts.rows.filter((i) => i.status === 'draft'));
      const old = (r) => (r.invoice_date ? day(r.invoice_date) < SINCE : false);
      const inv = await this._pages('invoices.list', full ? { sort: [{ field: 'invoice_date', order: 'desc' }] } : { filter: { updated_since: new Date(this.lastSyncAt - 2 * 3600000).toISOString().replace(/\.\d+Z$/, '+00:00') }, sort: [{ field: 'invoice_date', order: 'desc' }] }, old);
      const ids = await this._save('factuur', inv.rows.filter((i) => i.status !== 'draft' && !old(i)));
      const oldCredit = (r) => (r.credit_note_date ? day(r.credit_note_date) < SINCE : false);
      const cr = await this._pages('creditNotes.list', { filter: { credit_note_date_after: SINCE } });
      const crIds = await this._save('creditnota', cr.rows.filter((c) => !oldCredit(c)));
      if (drafts.complete) {
        // concept weg uit de lijst: geboekt (zelfde factuur, zelfde rij, nu met nummer) of gewist in Teamleader
        const gone = (await this._q("SELECT id FROM tl_invoices WHERE kind = 'factuur' AND status = 'draft' AND NOT (id = ANY($1::text[]))", [draftIds])).map((r) => r.id);
        for (let n = 0; n < gone.length; n += 100) {
          const chunk = gone.slice(n, n + 100); const found = (((await this.client.call('invoices.list', { filter: { ids: chunk }, page: { size: 100, number: 1 } })) || {}).data || []).filter((i) => chunk.includes(i.id)); // eslint-disable-line no-await-in-loop
          await this._save('factuur', found); const have = found.map((i) => i.id); // eslint-disable-line no-await-in-loop
          await this.pool.query('DELETE FROM tl_invoices WHERE id = ANY($1::text[]) AND NOT (id = ANY($2::text[]))', [chunk, have]); // eslint-disable-line no-await-in-loop
        }
      }
      // lege antwoorden nooit als "alles gewist" lezen
      if (full && inv.complete && ids.length) await this.pool.query("DELETE FROM tl_invoices WHERE kind = 'factuur' AND status <> 'draft' AND NOT (id = ANY($1::text[]))", [ids]);
      if (cr.complete && crIds.length) await this.pool.query("DELETE FROM tl_invoices WHERE kind = 'creditnota' AND NOT (id = ANY($1::text[]))", [crIds]);
      stats.invoices = ids.length + draftIds.length; this.lastSyncAt = started; if (full) this._lastFull = started;
      if (full) await this._projects();
      await this._references(); await this._titles();
    } catch (e) { stats.error = e.message; console.warn('[facturatieoverzicht] ophalen mislukt:', e.message); }
    this.lastRun = stats; return stats;
  }

  /** Alle projecten uit de oude projectmodule (ook afgewerkte), met hun deal. */
  async _projects() {
    const p = await this._pages('projects.list', { sort: [{ field: 'created_at', order: 'desc' }] });
    const rows = p.rows.filter((x) => x && x.id).map((x) => ({ id: x.id, deal_id: x.source && x.source.type === 'deal' ? x.source.id : null, title: String(x.title || '').slice(0, 200) }));
    for (let n = 0; n < rows.length; n += 500) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO tl_projects (id, deal_id, title, seen_at) SELECT DISTINCT ON (id) id, deal_id, title, now() FROM jsonb_to_recordset($1::jsonb) AS x(id text, deal_id text, title text)
        ON CONFLICT (id) DO UPDATE SET deal_id = EXCLUDED.deal_id, title = EXCLUDED.title, seen_at = now()`, [JSON.stringify(rows.slice(n, n + 500))]);
    }
  }

  /** Dealnummers (offertenummer in het overzicht), 100 per oproep. Een deal die Teamleader niet teruggeeft, vragen we niet opnieuw. */
  async _references(max = 2000) {
    const ids = (await this._q("SELECT deal_id FROM deals WHERE reference IS NULL AND deal_id NOT LIKE 'regie-%' AND deal_closed_at >= $1::date ORDER BY deal_closed_at DESC LIMIT $2", [SINCE, max])).map((r) => r.deal_id);
    for (let n = 0; n < ids.length; n += 100) {
      const chunk = ids.slice(n, n + 100); const got = new Map((((await this.client.call('deals.list', { filter: { ids: chunk }, page: { size: 100, number: 1 } })) || {}).data || []).map((d) => [d.id, d.reference || ''])); // eslint-disable-line no-await-in-loop
      if (!got.size) return;
      await this.pool.query('UPDATE deals d SET reference = x.ref FROM unnest($1::text[], $2::text[]) AS x(id, ref) WHERE d.deal_id = x.id', [chunk, chunk.map((id) => got.get(id) || '')]); // eslint-disable-line no-await-in-loop
    }
  }

  /** Omschrijving, offertenummer en schijf van de factuur zelf. Per ronde een beperkt aantal: eerst concepten en facturen zonder project, dan de rest. */
  async _titles(max = 150) {
    const rows = await this._q(`SELECT i.id FROM tl_invoices i WHERE i.kind = 'factuur' AND (i.title IS NULL OR i.offer_ref IS NULL OR i.step IS NULL OR i.lines_at IS NULL)
      ORDER BY (i.status = 'draft') DESC, (i.project_ref IS NULL AND i.deal_ref IS NULL) DESC, i.invoice_date DESC NULLS LAST LIMIT $1`, [max]);
    for (const r of rows) {
      let title = ''; let ref = ''; let lines = []; let info = { step: '', stepTotal: 0, settled: 0 };
      try {
        const d = ((await this.client.call('invoices.info', { id: r.id })) || {}).data || {}; // eslint-disable-line no-await-in-loop
        const g = (d.grouped_lines || []).find((x) => (x.section && x.section.title) || (x.line_items || []).length) || {};
        title = (g.section && g.section.title) || ((g.line_items || [])[0] || {}).description || '';
        info = invoiceLines(d.grouped_lines); lines = compactLines(d.grouped_lines);
        const words = [d.note, ...(d.grouped_lines || []).flatMap((x) => [x.section && x.section.title, ...(x.line_items || []).flatMap((y) => [y.description, y.extended_description])])];
        ref = words.map(offerRef).find(Boolean) || '';
      } catch (e) { if (e.status !== 404) return; }
      await this.pool.query('UPDATE tl_invoices SET title = $2, offer_ref = $3, step = $4, settled = $5, step_total = $6, lines = $7, lines_at = now() WHERE id = $1', [r.id, String(title).split('\n')[0].trim().slice(0, 160), ref, info.step, info.settled, info.stepTotal, JSON.stringify(lines)]); // eslint-disable-line no-await-in-loop
    }
  }

  // ---------- overzicht ----------
  async _build() {
    const [deals, invoices, made, regie, loose, edits, items, lines, tlp, xl] = await Promise.all([
      this._q(`SELECT d.deal_id, d.customer, d.title AS deal_title, d.deal_closed_at::text AS ordered, d.reference, COALESCE(d.customer_tl_id, d.customer_id) AS cid, d.customer_id, p.project_id, p.legacy_project_id, p.project_title, p.closed, f.total_excl, f.taxes, n.deal_id AS skipped
        FROM deals d LEFT JOIN projects p ON p.deal_id = d.deal_id LEFT JOIN deal_financials f ON f.deal_id = d.deal_id LEFT JOIN deal_no_project n ON n.deal_id = d.deal_id WHERE d.reopened_at IS NULL`),
      this._q('SELECT id, kind, number, status, invoice_date::text AS invoice_date, excl::float8 AS excl, incl::float8 AS incl, customer_id, customer_name, project_ref, deal_ref, invoice_ref, title, offer_ref, step, settled::float8 AS settled, step_total::float8 AS step_total, web_url FROM tl_invoices'),
      this._q('SELECT i.invoice_id, p.deal_id FROM cockpit_invoices i JOIN projects p ON p.project_id = i.project_id WHERE i.invoice_id IS NOT NULL UNION SELECT l.invoice_id, p.deal_id FROM invoice_project_links l JOIN projects p ON p.project_id = l.project_id'),
      this._q('SELECT i.invoice_id, p.deal_id FROM regie_invoices i JOIN projects p ON p.project_id = i.project_id'),
      this._q('SELECT invoice_id, title FROM loose_orders WHERE invoice_id IS NOT NULL'),
      this._q('SELECT key, data FROM ledger_edits'), this._q('SELECT id, customer_id, customer_name, created_at FROM ledger_items'),
      this._q('SELECT id, item_key, label, excl::float8 AS excl, vat_rate::float8 AS vat_rate, number, line_date::text AS line_date, color FROM ledger_lines ORDER BY id'), this._q('SELECT id, deal_id, title FROM tl_projects'), this._excel(),
    ]);
    const linked = new Set([...invoices.flatMap((i) => [i.project_ref, i.deal_ref]), ...made.map((x) => x.deal_id), ...regie.map((x) => x.deal_id)].filter(Boolean));
    for (const p of tlp) if (p.deal_id && linked.has(p.id)) linked.add(p.deal_id);
    const keep = deals.filter((d) => d.ordered >= SINCE || [d.deal_id, d.legacy_project_id, d.project_id].some((x) => x && linked.has(x)));
    const built = buildLedger({ since: SINCE, excel: excelLayer(xl && xl.data, invoices, cleanNumber), invoices, items, lines, projects: new Map(tlp.map((p) => [p.id, { dealId: p.deal_id, title: p.title }])), edits: new Map(edits.map((e) => [e.key, e.data])), owners: new Map([...made, ...regie].map((x) => [x.invoice_id, x.deal_id])), titles: new Map(loose.filter((x) => x.title).map((x) => [x.invoice_id, x.title])),
      deals: keep.map((d) => ({ dealId: d.deal_id, projectId: d.project_id, customerId: d.customer_id || d.cid || null, customer: d.customer, title: d.project_title || d.deal_title, orderedOn: d.ordered, reference: d.reference || null,
        total: d.skipped && !d.project_id ? null : d.total_excl, taxes: d.taxes, closed: d.closed, regie: d.deal_id.startsWith('regie-'), refs: [d.legacy_project_id, d.project_id] })) });
    return { ...built, invoices, xl };
  }

  async overview({ q = '', show = 'open', limit = 60 } = {}, user = null) {
    const all = await this._build(); const s = fold(q).trim(); const n = cleanNumber(s) || '';
    const hit = (c) => !s || fold(c.customer).includes(s) || c.items.some((w) => fold(w.title).includes(s) || (/\d/.test(n) && (cleanNumber(w.offer || '') || '').includes(n)) || (/\d/.test(n) && w.lines.some((l) => (l.number || '').includes(n))));
    const list = all.customers.filter((c) => (show === 'alles' || (show === 'nakijken' ? c.check : c.open) || !!s) && hit(c)); const max = Math.min(Math.max(parseInt(limit, 10) || 60, 1), 5000);
    return { customers: list.slice(0, max), found: list.length, totals: all.totals, since: SINCE, canEdit: await this.canEdit(user), sync: this.lastRun, running: !!this._running, excel: this._excelInfo(all.xl) };
  }

  // ---------- controle bij afsluiten ----------
  static billingState(w) {
    if (!w || w.done) return { state: 'ok', amount: w ? w.amount : null, open: 0, invoices: 0, drafts: 0 };
    const real = w.lines.filter((l) => !l.rest && !l.credit && !(l.own && !l.number)); const open = Math.round(w.lines.filter((l) => l.color === 'oranje').reduce((s, l) => s + (l.excl || 0), 0) * 100) / 100;
    const drafts = real.filter((l) => l.color === 'blauw').length; const old = (w.ok || w.date || SINCE) < SINCE;
    return { state: old ? 'ok' : !real.length ? 'niets' : open > 1 ? 'deels' : 'ok', amount: w.amount, open, invoices: real.length - drafts, drafts };
  }

  /** Is deze bestelling gefactureerd? Leest eerst de laatste wijzigingen uit Teamleader (hoogstens 12 s wachten). */
  async dealStatus(dealId) {
    if (Date.now() - this._lastRun > 60000 || this._running) { let t; await Promise.race([this.run({ force: true }), new Promise((r) => { t = setTimeout(r, 12000); })]); clearTimeout(t); }
    for (const c of (await this._build()).customers) for (const w of c.items) if (w.dealId === dealId) return LedgerService.billingState(w);
    return { state: 'niets', amount: null, open: 0, invoices: 0, drafts: 0 }; // geen factuur en geen gekend bedrag
  }

  /** Afgesloten projecten waarvoor nog geen enkele factuur of concept bestaat. */
  async closedUnbilled() {
    const out = [];
    for (const c of (await this._build()).customers) for (const w of c.items) if (w.closed && w.projectId && w.amount > 0 && !w.done && LedgerService.billingState(w).state === 'niets') out.push({ projectId: w.projectId, dealId: w.dealId, customer: c.customer, title: w.title, orderedOn: w.ok, amount: w.amount });
    return out.sort((a, b) => String(b.orderedOn || '').localeCompare(String(a.orderedOn || '')));
  }

  // ---------- Excel van Isabel ----------
  async _excel() { return (await this._q('SELECT id, file_name, uploaded_by, uploaded_at, data FROM ledger_excel ORDER BY id DESC LIMIT 1'))[0] || null; }

  _excelInfo(x) { return x ? { fileName: x.file_name, by: x.uploaded_by, at: x.uploaded_at, savedAt: x.data.savedAt, savedBy: x.data.savedBy, lastDate: x.data.lastDate, lastNumber: x.data.lastNumber, invoices: Object.keys(x.data.invoices).length, items: x.data.items.length } : null; }

  /** Excel inlezen: vervangt het vorige bestand volledig. Raakt Teamleader en de eigen aanpassingen in de cockpit niet. */
  async importExcel(buffer, fileName, user) {
    await this._assertEdit(user); if (!Buffer.isBuffer(buffer) || !buffer.length) throw fail(400, 'Kies een Excel-bestand (.xlsx).');
    const data = await parseExcel(buffer); const prev = await this._excel();
    if (prev && prev.data.savedAt && data.savedAt && data.savedAt < prev.data.savedAt) throw fail(409, `Dit bestand is ouder (bewaard op ${data.savedAt.slice(0, 10).split('-').reverse().join('/')}) dan het bestand dat al ingelezen is.`);
    await this.pool.query('INSERT INTO ledger_excel (file_name, uploaded_by, data) VALUES ($1,$2,$3)', [text(fileName, 200) || 'Facturatieoverzicht.xlsx', user.name || null, JSON.stringify(data)]);
    await this.pool.query('DELETE FROM ledger_excel WHERE id NOT IN (SELECT id FROM ledger_excel ORDER BY id DESC LIMIT 5)');
    return this.compare(user);
  }

  async compare(user = null) {
    const all = await this._build(); if (!all.xl) return { excel: null, diff: null, canEdit: await this.canEdit(user) };
    return { excel: this._excelInfo(all.xl), canEdit: await this.canEdit(user), diff: compareExcel(all.xl.data, { customers: all.customers, tl: all.invoices, cleanNumber, since: SINCE }) };
  }

  // ---------- aanpassen ----------
  async _merge(key, patch, user) {
    const cur = ((await this._q('SELECT data FROM ledger_edits WHERE key = $1', [key]))[0] || {}).data || {}; const next = { ...cur, ...patch };
    for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k];
    if (Object.keys(next).length) await this.pool.query('INSERT INTO ledger_edits (key, data, updated_by) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()', [key, JSON.stringify(next), (user && user.name) || null]);
    else await this.pool.query('DELETE FROM ledger_edits WHERE key = $1', [key]);
  }

  /** Eén cel bewaren. Leeg = terug naar wat Teamleader zegt (bij een eigen regel: leeg). */
  async edit({ key, field, value } = {}, user) {
    await this._assertEdit(user); const k = String(key || '');
    if (/^c:[^\n]{1,120}$/.test(k)) { if (!['name', 'note'].includes(field)) throw fail(400, 'Ongeldig veld.'); await this._merge(k, { [field]: text(value, field === 'note' ? 1000 : 200) || null }, user); return { ok: true }; }
    if (/^l:\d{1,9}$/.test(k)) {
      const cols = { label: ['label', (v) => text(v, 200) || null], excl: ['excl', amount], number: ['number', (v) => text(v, 40) || null], date: ['line_date', date], color: ['color', (v) => (['blauw', 'oranje'].includes(v) ? v : null)],
        rate: ['vat_rate', (v) => { if (v === '' || v == null) return null; if (![0, 0.06, 0.12, 0.21].includes(Number(v))) throw fail(400, 'Ongeldig btw-tarief.'); return Number(v); }] };
      if (!Object.hasOwn(cols, field)) throw fail(400, 'Ongeldig veld.'); const [col, fn] = cols[field];
      const r = await this.pool.query(`UPDATE ledger_lines SET ${col} = $2 WHERE id = $1`, [Number(k.slice(2)), fn(value)]); if (!r.rowCount) throw fail(404, 'Regel niet gevonden.'); return { ok: true };
    }
    if (!ITEM_RE.test(k)) throw fail(400, 'Ongeldige regel.');
    if (field === 'label') { if (!k.startsWith('i:')) throw fail(400, 'Ongeldig veld.'); await this._merge(k, { label: text(value, 200) || null }, user); return { ok: true }; }
    if (field === 'item') { // factuur naar een ander project van het overzicht
      if (!k.startsWith('i:') || (value && !HOME_RE.test(String(value)))) throw fail(400, 'Kies een project.');
      await this._merge(k, { item: value || null }, user); return { ok: true };
    }
    const f = { title: (v) => text(v, 200) || null, offer: (v) => text(v, 60) || null, note: (v) => text(v, 1000) || null, ok: date, amount, done: (v) => (v ? true : null) };
    if (!Object.hasOwn(f, field)) throw fail(400, 'Ongeldig veld.');
    await this._merge(k, { [field]: f[field](value) }, user); return { ok: true };
  }

  async addItem({ customerId, customerName } = {}, user) {
    await this._assertEdit(user); const id = text(customerId, 200); const name = text(customerName, 200); if (!id || !name) throw fail(400, 'Kies een klant.');
    const r = await this._q('INSERT INTO ledger_items (customer_id, customer_name, created_by) VALUES ($1,$2,$3) RETURNING id', [id, name, user.name || null]); return { ok: true, key: `m:${r[0].id}` };
  }

  async addLine({ itemKey, color = 'oranje' } = {}, user) {
    await this._assertEdit(user); if (!HOME_RE.test(String(itemKey || ''))) throw fail(400, 'Een regel toevoegen kan enkel bij een project of eigen werk.');
    const r = await this._q("INSERT INTO ledger_lines (item_key, label, color, created_by) VALUES ($1, 'nieuwe schijf', $2, $3) RETURNING id", [itemKey, ['blauw', 'oranje'].includes(color) ? color : null, user.name || null]); return { ok: true, key: `l:${r[0].id}` };
  }

  /** Enkel eigen regels en eigen werken; wat uit Teamleader komt, verdwijnt enkel daar. */
  async remove({ key } = {}, user) {
    await this._assertEdit(user); const m = /^([lm]):(\d{1,9})$/.exec(String(key || '')); if (!m) throw fail(400, 'Enkel eigen regels kan je verwijderen.');
    if (m[1] === 'l') await this.pool.query('DELETE FROM ledger_lines WHERE id = $1', [Number(m[2])]);
    else {
      await this.pool.query('DELETE FROM ledger_lines WHERE item_key = $1', [key]); await this.pool.query('DELETE FROM ledger_edits WHERE key = $1', [key]);
      await this.pool.query("UPDATE ledger_edits SET data = data - 'item' WHERE data->>'item' = $1", [key]); await this.pool.query('DELETE FROM ledger_items WHERE id = $1', [Number(m[2])]);
    }
    return { ok: true };
  }

  /** Zelfde overzicht als Excel-bestand (Buffer). */
  async excel(query, user) {
    const { customers } = await this.overview({ ...query, limit: 5000 }, user); return require('./ledgerExcel').buildExcel(customers);
  }
}

module.exports = { LedgerService, amount, SINCE };
