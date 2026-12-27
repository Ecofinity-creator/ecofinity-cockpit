/**
 * Premiedocumenten voor warmtepompen en warmtepompboilers (Mijn VerbouwPremie).
 *
 *  - scan(): zoekt projecten waarvan alles gefactureerd en geboekt is -> "te doen";
 *  - detail(): vult alles in wat al gekend is (klant, werfadres, EAN, plaatsing, eindfactuur, toestel uit de offerte);
 *  - sign(): maakt het attest, enkel door de persoon die tekent, en enkel als er niets ontbreekt;
 *  - de klantmail (fase 'pa') vertrekt pas na een klik en krijgt attest + productlabel als bijlage.
 * De klant vraagt de premie zelf aan; de cockpit dient niets in.
 */
const { buildAttest, LABELS, REFRIGERANTS } = require('./attest');
const R = require('./premiumRules');
const { customerAddressOf } = require('../billing/deliveryAddress');
const { rank } = require('../billing/invoiceHoldService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const START = '2026-12-01'; // oudere eindfacturen: de attesten werden met de hand gemaakt
const PER_RUN = 12;
const MAX_LABEL = 1.6 * 1024 * 1024; // samen met het attest onder de grens van Microsoft Graph
const iso = (d) => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date());
const str = (v, max = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const num = (v) => { if (v == null || v === '') return null; const n = Number(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 && n < 1e7 ? n : NaN; };
const bool = (v) => (v === true || v === false ? v : null);
const KINDS = ['boiler', 'll', 'lw', 'geo', 'hybride'];
const NVT = ['epb', 'anders'];
const COMPANY = { company: 'Ecofinity BV', vat: 'BE1025223583', stamp: ['Riedeplein 15, 9660 Brakel', 'BE 1025.223.583', 'info@ecofinity.eu'] };
const fmt = (d) => (d ? d.split('-').reverse().join('/') : '');

/** Bewaarde invoer gaat voor, maar een leeg factuur- of plaatsingsveld wordt aangevuld zodra Teamleader het kent. */
function mergeForm(live, saved) {
  const out = { ...live, ...(saved || {}) };
  for (const k of ['placedOn', 'invoiceDate', 'invoiceNumber', 'amountIncl']) if (out[k] == null || out[k] === '') out[k] = live[k];
  return out;
}

class PremiumService {
  constructor({ pool, client, billing, inspections = null, documents = null }) {
    this.pool = pool; this.client = client; this.billing = billing; this.inspections = inspections; this.documents = documents; this._running = false;
  }

  /* ---------- welke projecten ---------- */
  async _candidates() {
    const rows = (await this.pool.query(`SELECT p.*, d.customer, d.customer_tl_id, d.customer_tl_type, d.deal_closed_at AS ordered, f.state, f.checked_at
        FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN premium_files f ON f.project_id = p.project_id
       WHERE d.deal_closed_at > now() - interval '30 months' AND (f.project_id IS NULL OR (f.state = 'wacht' AND f.checked_at < now() - interval '12 hours'))
       ORDER BY f.checked_at NULLS FIRST, d.deal_closed_at DESC`)).rows;
    return rows.filter((p) => R.kindOf(p.project_title) && (p.closed || rank(p.cockpit_phase_code || p.current_phase_code) >= rank('06')));
  }

  /** In porties, tijdens de gewone ronde: is alles gefactureerd en geboekt? */
  async scan(max = PER_RUN) {
    if (this._running) return 0;
    this._running = true; let n = 0;
    try {
      for (const p of (await this._candidates()).slice(0, max)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this._checkInvoiced(p); n += 1;
        } catch (e) { console.warn(`[premie] ${p.project_id}:`, e.message); if (e.status === 429) break; }
      }
    } finally { this._running = false; }
    return n;
  }

  /** Facturen van het project; bij oude projecten zonder koppeling die van de klant, op bedrag herkend. */
  async _invoices(row, total) {
    if (row.legacy_project_id || row.local_only) return { own: await this.billing.teamleaderInvoices(row), others: [] };
    if (!row.customer_tl_id) return { own: [], others: [] };
    const all = await this.billing.customerInvoices({ type: row.customer_tl_type, id: row.customer_tl_id }, iso(row.ordered));
    const own = R.projectInvoices(all, total);
    return { own, others: own.length ? [] : all.filter((i) => i.status !== 'draft') };
  }

  async _checkInvoiced(row) {
    const fin = await this.billing.getFinancials(row.deal_id);
    const { own: inv } = await this._invoices(row, fin && fin.totalExcl);
    const last = R.finalInvoice(inv, fin && fin.totalExcl);
    const state = !last ? 'wacht' : (last.date || '') < START ? 'oud' : 'todo';
    await this.pool.query(`INSERT INTO premium_files (project_id, kind, state, invoice_date, invoice_number) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (project_id) DO UPDATE SET state = CASE WHEN premium_files.state = 'wacht' THEN EXCLUDED.state ELSE premium_files.state END,
        invoice_date = COALESCE(EXCLUDED.invoice_date, premium_files.invoice_date), invoice_number = COALESCE(EXCLUDED.invoice_number, premium_files.invoice_number), checked_at = now()`,
    [row.project_id, R.kindOf(row.project_title) || 'wp', state, last ? last.date : null, last ? last.number : null]);
  }

  _view(r) {
    return { projectId: r.project_id, customer: r.customer, title: r.project_title, kind: r.kind, kindLabel: R.KIND_LABEL[r.kind] || r.kind, state: r.state,
      invoiceDate: iso(r.invoice_date), invoiceNumber: r.invoice_number, signedAt: r.signed_at, signedBy: r.signed_by, sentAt: r.sent_at,
      nvtReason: r.nvt_reason || null, nvtBy: r.nvt_by || null, nvtAt: r.nvt_at || null };
  }

  async list(user) {
    const rows = (await this.pool.query(`SELECT f.project_id, f.kind, f.state, f.invoice_date, f.invoice_number, f.signed_at, f.signed_by, f.sent_at, f.nvt_reason, f.nvt_by, f.nvt_at, p.project_title, d.customer
        FROM premium_files f JOIN projects p ON p.project_id = f.project_id JOIN deals d ON d.deal_id = p.deal_id
       WHERE f.state IN ('todo','klaar','verstuurd','nvt') ORDER BY f.invoice_date DESC NULLS LAST`)).rows;
    return { files: rows.map((r) => this._view(r)), devices: await this.devices(), signer: await this.signer(user), waiting: (await this._candidates()).length };
  }

  /** Een ander (ouder) project zoeken om toch een attest te maken. */
  async search(q) {
    const t = str(q, 80); if (t.length < 2) return { projects: [] };
    const rows = (await this.pool.query(`SELECT p.project_id, p.project_title, d.customer, f.state FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN premium_files f ON f.project_id = p.project_id
       WHERE d.customer ILIKE $1 ORDER BY d.deal_closed_at DESC LIMIT 60`, [`%${t.replace(/[\\%_]/g, '\\$&')}%`])).rows;
    return { projects: rows.filter((r) => R.kindOf(r.project_title)).map((r) => ({ projectId: r.project_id, customer: r.customer, title: r.project_title, state: r.state || null })) };
  }

  async open(projectId) {
    const row = await this._project(projectId);
    await this._checkInvoiced(row);
    await this.pool.query("UPDATE premium_files SET state = 'todo', nvt_reason = NULL, nvt_by = NULL, nvt_at = NULL WHERE project_id = $1 AND state IN ('oud','wacht','nvt')", [projectId]);
    return { ok: true };
  }

  async setState(projectId, state) {
    if (state !== 'todo') throw fail(400, 'Ongeldige keuze.');
    await this.pool.query("UPDATE premium_files SET state = 'todo', pdf = NULL, signed_at = NULL WHERE project_id = $1", [projectId]);
    return { ok: true };
  }

  /** Geen premie voor dit project (reden: epb of anders). Kan ook al vóór de eindfactuur; een getekend attest blijft staan. */
  async exempt(projectId, reason, author) {
    if (!NVT.includes(reason)) throw fail(400, 'Kies een reden.');
    const row = await this._project(projectId);
    const r = await this.pool.query(`INSERT INTO premium_files (project_id, kind, state, nvt_reason, nvt_by, nvt_at) VALUES ($1,$2,'nvt',$3,$4,now())
      ON CONFLICT (project_id) DO UPDATE SET state = 'nvt', nvt_reason = $3, nvt_by = $4, nvt_at = now() WHERE premium_files.state NOT IN ('klaar','verstuurd') RETURNING nvt_reason, nvt_by, nvt_at`,
    [projectId, R.kindOf(row.project_title) || 'wp', reason, author || null]);
    if (!r.rows.length) throw fail(409, 'Voor dit project is al een attest getekend. Klik eerst op "Opnieuw maken".');
    return { reason: r.rows[0].nvt_reason, by: r.rows[0].nvt_by, at: r.rows[0].nvt_at };
  }

  /** Toch wel premie: het project volgt opnieuw de gewone weg (in de lijst zodra alles gefactureerd is). */
  async unexempt(projectId) {
    const row = await this._project(projectId);
    const r = await this.pool.query("UPDATE premium_files SET state = CASE WHEN invoice_number IS NULL THEN 'wacht' ELSE 'todo' END, nvt_reason = NULL, nvt_by = NULL, nvt_at = NULL WHERE project_id = $1 AND state = 'nvt' RETURNING state", [projectId]);
    // nog geen eindfactuur gekend: meteen nakijken; lukt dat nu niet, dan doet de gewone ronde het
    if (r.rows.length && r.rows[0].state === 'wacht') await this._checkInvoiced(row).catch((e) => console.warn(`[premie] ${projectId}:`, e.message));
    return { ok: true };
  }

  /* ---------- toestellen ---------- */
  _dev(r) {
    const n = (v) => (v == null ? null : Number(v));
    return { id: r.id, kind: r.kind, brand: r.brand, model: r.model, matchTerms: r.match_terms || '', thermalKw: n(r.thermal_kw), compressorKw: n(r.compressor_kw), label: r.label || null, ns: n(r.ns),
      refrigerant: r.refrigerant || null, canCool: r.can_cool, smartGrid: r.smart_grid, hasLabelFile: !!r.label_name, labelName: r.label_name || null };
  }

  async devices() {
    return (await this.pool.query('SELECT id, kind, brand, model, match_terms, thermal_kw, compressor_kw, label, ns, refrigerant, can_cool, smart_grid, label_name FROM premium_devices ORDER BY kind, brand, model')).rows.map((r) => this._dev(r));
  }

  async saveDevice(id, b, author) {
    if (!KINDS.includes(b.kind)) throw fail(400, 'Kies de soort toestel.');
    const brand = str(b.brand, 80); const model = str(b.model, 80);
    if (!brand || !model) throw fail(400, 'Vul merk en type in.');
    const t = num(b.thermalKw); const c = num(b.compressorKw); const ns = num(b.ns);
    if ([t, c, ns].some(Number.isNaN) || [t, c].some((v) => v > 999) || ns > 999) throw fail(400, 'Een vermogen of percentage is geen geldig getal.');
    const label = b.label ? (LABELS.includes(b.label) ? b.label : NaN) : null; if (Number.isNaN(label)) throw fail(400, 'Ongeldig productlabel.');
    const v = [b.kind, brand, model, str(b.matchTerms, 200) || null, t, c, label, ns, str(b.refrigerant, 20) || null, bool(b.canCool), bool(b.smartGrid), author || null];
    try {
      const r = id ? await this.pool.query('UPDATE premium_devices SET kind=$2, brand=$3, model=$4, match_terms=$5, thermal_kw=$6, compressor_kw=$7, label=$8, ns=$9, refrigerant=$10, can_cool=$11, smart_grid=$12, created_by=COALESCE(created_by,$13), updated_at=now() WHERE id=$1 RETURNING id', [id, ...v])
        : await this.pool.query('INSERT INTO premium_devices (kind, brand, model, match_terms, thermal_kw, compressor_kw, label, ns, refrigerant, can_cool, smart_grid, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id', v);
      if (!r.rows.length) throw fail(404, 'Toestel niet gevonden.');
      return (await this.devices()).find((d) => d.id === r.rows[0].id);
    } catch (e) { if (e.code === '23505') throw fail(409, 'Dit toestel staat al in de lijst.'); throw e; }
  }

  async deleteDevice(id) { await this.pool.query('DELETE FROM premium_devices WHERE id = $1', [id]); return { ok: true }; }

  async saveLabel(id, buffer, name) {
    const type = !Buffer.isBuffer(buffer) || buffer.length < 8 ? null : buffer.slice(0, 5).toString() === '%PDF-' ? 'application/pdf' : buffer.slice(1, 4).toString() === 'PNG' ? 'image/png' : buffer[0] === 0xff && buffer[1] === 0xd8 ? 'image/jpeg' : null;
    if (!type) throw fail(400, 'Kies een pdf, png of jpg.');
    if (buffer.length > MAX_LABEL) throw fail(413, 'Dit bestand is te groot om te mailen (max. 1,6 MB).');
    const r = await this.pool.query('UPDATE premium_devices SET label_file = $2, label_name = $3, label_type = $4, updated_at = now() WHERE id = $1 RETURNING id', [id, buffer, str(name, 120).replace(/[\\/:*?"<>|]/g, '') || 'productlabel', type]);
    if (!r.rows.length) throw fail(404, 'Toestel niet gevonden.');
    return (await this.devices()).find((d) => d.id === id);
  }

  async labelFile(id) {
    const r = (await this.pool.query('SELECT label_file, label_name, label_type FROM premium_devices WHERE id = $1', [id])).rows[0];
    if (!r || !r.label_file) throw fail(404, 'Geen productlabel bij dit toestel.');
    return { buffer: r.label_file, name: r.label_name, type: r.label_type };
  }

  /* ---------- wie tekent ---------- */
  async signer(user) {
    const r = (await this.pool.query('SELECT user_id, name, rescert FROM premium_signer WHERE id = 1')).rows[0];
    return r ? { name: r.name, rescert: r.rescert, isMe: !!(user && String(user.id) === r.user_id) } : null;
  }

  /** De ingelogde gebruiker zet zijn EIGEN handtekening; enkel hij kan er daarna mee tekenen. */
  async saveSigner(user, b) {
    if (!user || !user.id) throw fail(403, 'Meld je eerst aan om je handtekening te bewaren.');
    const cur = (await this.pool.query('SELECT user_id FROM premium_signer WHERE id = 1')).rows[0];
    if (cur && cur.user_id !== String(user.id) && user.role !== 'admin') throw fail(403, 'Enkel de persoon die tekent kan dit wijzigen.');
    const name = str(b.name, 80); const rescert = str(b.rescert, 20);
    if (!name || !/^[0-9A-Z./-]{3,20}$/i.test(rescert)) throw fail(400, 'Vul je naam en RESCert-nummer in.');
    const png = Buffer.from(String(b.signature || '').replace(/^data:image\/png;base64,/, ''), 'base64');
    if (png.length < 200 || png.length > 400000 || png.slice(1, 4).toString() !== 'PNG') throw fail(400, 'Teken eerst je handtekening.');
    await this.pool.query(`INSERT INTO premium_signer (id, user_id, name, rescert, signature) VALUES (1,$1,$2,$3,$4)
      ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, name = EXCLUDED.name, rescert = EXCLUDED.rescert, signature = EXCLUDED.signature, updated_at = now()`, [String(user.id), name, rescert, png]);
    return this.signer(user);
  }

  /* ---------- één dossier ---------- */
  async _project(projectId) {
    const r = (await this.pool.query('SELECT p.*, d.customer, d.customer_tl_id, d.customer_tl_type, d.deal_closed_at AS ordered FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [projectId])).rows[0];
    if (!r) throw fail(404, 'Project niet gevonden.');
    return r;
  }

  /** Klantgegevens, werfadres, facturen en offertelijnen uit Teamleader. */
  async _gather(row) {
    const { deal, quotation } = await this.billing._dealWithAcceptedQuotation(row.deal_id);
    const c = (deal && deal.lead && deal.lead.customer) || { type: row.customer_tl_type, id: row.customer_tl_id };
    const company = c.type === 'company';
    const cust = c.id ? (await this.client.call(company ? 'companies.info' : 'contacts.info', { id: c.id })).data || {} : {};
    const saved = (await this.pool.query('SELECT * FROM project_delivery_addresses WHERE project_id = $1', [row.project_id])).rows[0];
    const primary = ((cust.addresses || []).find((a) => a && a.type === 'primary' && a.address && a.address.line_1) || {}).address;
    const addr = saved && !saved.same_as_customer ? saved : (primary || customerAddressOf(cust) || {});
    const phone = (re) => ((cust.telephones || []).find((t) => t && re.test(t.type || '')) || {}).number || '';
    const mails = cust.emails || [];
    const total = quotation && quotation.total && quotation.total.tax_exclusive ? Number(quotation.total.tax_exclusive.amount) : null;
    const { own: inv, others } = await this._invoices({ ...row, customer_tl_id: c.id, customer_tl_type: c.type }, total);
    const last = R.finalInvoice(inv, total) || null;
    const place = (await this.pool.query('SELECT install_date, end_date FROM project_appointments WHERE project_id = $1 UNION ALL SELECT install_date, end_date FROM project_installations WHERE project_id = $1', [row.project_id])).rows[0];
    let ean = null;
    if (this.inspections && c.id) ean = (await this.inspections.readCustomer(c.type, c.id).catch(() => ({}))).ean || null;
    const sib = c.id ? (await this.pool.query('SELECT p.project_id, p.project_title FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE d.customer_tl_id = $1 AND p.project_id <> $2', [c.id, row.project_id])).rows : [];
    const text = (l) => `${l.description || ''} ${l.extended_description || ''}`.replace(/[*_\\]/g, '').replace(/\s+/g, ' ');
    return {
      company, totalExcl: total, lines: ((quotation && quotation.grouped_lines) || []).flatMap((g) => g.line_items || []).map(text),
      invoices: inv.filter((i) => i.status !== 'draft').map((i) => ({ number: i.number, date: i.date })), others: others.map((i) => ({ number: i.number, date: i.date, amountIncl: i.totalIncl })), allBooked: !!last,
      siblings: sib.map((s) => ({ title: s.project_title, kind: R.kindOf(s.project_title) })).filter((s) => s.kind),
      form: {
        name: company ? cust.name || row.customer : [cust.first_name, cust.last_name].filter(Boolean).join(' ') || row.customer,
        street: addr.line_1 || '', city: [addr.postal_code, addr.city].filter(Boolean).join(' '), phone: phone(/^phone$/), mobile: phone(/mobile/),
        email: ((mails.find((m) => m.type === 'primary') || mails[0] || {}).email) || '', ean: ean ? String(ean).replace(/\D/g, '') : '',
        placedOn: place ? iso(place.end_date) || iso(place.install_date) : '', invoiceDate: last ? last.date : '', invoiceNumber: last ? last.number || '' : '', amountIncl: last && last.totalIncl != null ? last.totalIncl : null,
      },
    };
  }

  async detail(projectId) {
    const row = await this._project(projectId);
    const f = (await this.pool.query('SELECT * FROM premium_files WHERE project_id = $1', [projectId])).rows[0];
    if (!f) throw fail(404, 'Dit project staat nog niet in de lijst.');
    const g = await this._gather(row); const devices = await this.devices();
    const best = devices.map((d) => [R.matches(d, g.lines), d]).filter(([n, d]) => n && (f.kind === 'wp' || d.kind === f.kind)).sort((a, b) => b[0] - a[0])[0];
    const device = devices.find((d) => d.id === f.device_id) || (best && best[1]) || null;
    const kind = f.kind === 'wp' && device ? device.kind : f.kind;
    const form = mergeForm(g.form, f.form); const answers = f.answers || (kind === 'lw' ? { soleHeating: true } : {});
    return { ...this._view({ ...f, customer: row.customer, project_title: row.project_title }), kind, form, answers, deviceId: device ? device.id : null, recognised: !!best,
      guess: device ? null : R.guessDevice(kind, g.lines), offer: g.lines.filter((l) => /warmtepomp|boiler|unit|toestel|kW|MXZ|PUZ|SUZ|MUZ|VW[FL]/i.test(l)).slice(0, 4).map((l) => l.slice(0, 260)),
      invoices: g.invoices, others: g.others, allBooked: g.allBooked, check: R.check({ kind, device, form, answers, totalExcl: g.totalExcl, company: g.company, siblings: g.siblings, today: today() }) };
  }

  _input(b) {
    const f = b.form || {}; const a = b.answers || {}; const amt = num(f.amountIncl);
    if (Number.isNaN(amt)) throw fail(400, 'Het bedrag is geen geldig getal.');
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
    return { kind: KINDS.includes(b.kind) ? b.kind : null, deviceId: Number(b.deviceId) || null,
      form: { name: str(f.name), street: str(f.street), city: str(f.city), phone: str(f.phone, 40), mobile: str(f.mobile, 40), email: str(f.email), ean: String(f.ean || '').replace(/\D/g, '').slice(0, 18),
        placedOn: day(f.placedOn), invoiceDate: day(f.invoiceDate), invoiceNumber: str(f.invoiceNumber, 40), amountIncl: amt },
      answers: Object.fromEntries(['replacesElectric', 'gasAvailable', 'soleHeating', 'fossilFree'].map((k) => [k, bool(a[k])]).filter(([, v]) => v !== null)) };
  }

  /** Ingevulde gegevens bewaren en opnieuw nakijken. */
  async save(projectId, b) {
    const x = this._input(b);
    const r = await this.pool.query("UPDATE premium_files SET kind = COALESCE($2, kind), device_id = $3, form = $4, answers = $5 WHERE project_id = $1 AND state IN ('todo','oud','wacht') RETURNING project_id",
      [projectId, x.kind, x.deviceId, JSON.stringify(x.form), JSON.stringify(x.answers)]);
    if (!r.rows.length) throw fail(409, 'Dit attest is al getekend. Klik eerst op "Opnieuw maken".');
    return this.detail(projectId);
  }

  _data(d, device, signer) {
    return { contractor: { ...COMPANY, name: signer ? signer.name : '', rescert: signer ? signer.rescert : '' }, ...d.form, device, answers: d.answers, signedOn: today() };
  }

  async preview(projectId) {
    const d = await this.detail(projectId); const device = (await this.devices()).find((x) => x.id === d.deviceId);
    if (!device || !KINDS.includes(d.kind)) throw fail(409, 'Kies eerst het toestel.');
    return buildAttest(d.kind, this._data(d, device, await this.signer(null)), null);
  }

  async sign(projectId, user) {
    const s = (await this.pool.query('SELECT * FROM premium_signer WHERE id = 1')).rows[0];
    if (!s) throw fail(409, 'Bewaar eerst je handtekening en RESCert-nummer.');
    if (!user || String(user.id) !== s.user_id) throw fail(403, `Enkel ${s.name} kan de attesten tekenen.`);
    const d = await this.detail(projectId);
    if (!['todo', 'oud', 'wacht'].includes(d.state)) throw fail(409, 'Dit attest is al getekend.');
    if (d.check.blocks.length) throw fail(409, `Geen recht op de premie: ${d.check.blocks.join(' ')}`);
    if (d.check.missing.length) throw fail(409, `Nog in te vullen: ${d.check.missing.join(', ')}.`);
    const device = (await this.devices()).find((x) => x.id === d.deviceId);
    const pdf = await buildAttest(d.kind, this._data(d, device, s), s.signature);
    await this.pool.query("UPDATE premium_files SET state = 'klaar', kind = $2, device_id = $3, form = $4, answers = $5, pdf = $6, signed_at = now(), signed_by = $7, invoice_date = $8, invoice_number = $9 WHERE project_id = $1",
      [projectId, d.kind, d.deviceId, JSON.stringify(d.form), JSON.stringify(d.answers), pdf, s.name, d.form.invoiceDate, d.form.invoiceNumber]);
    const warnings = [];
    if (this.documents && this.documents.configured) {
      try {
        const base = await this.documents.ensureProjectFolder(projectId); const { driveId } = await this.documents.drive();
        const sub = (await this.documents.getSettings()).subfolders.find((x) => /documentatie/i.test(x)) || '06 Documentatie & handleidingen';
        const folder = await this.documents._ensureChild(driveId, base.id, sub);
        await this.documents.upload(folder.id, `Premieattest ${R.KIND_LABEL[d.kind].toLowerCase()} ${today()}.pdf`, pdf, user);
      } catch (e) { warnings.push(`Niet in het klantdossier bewaard: ${e.message}`); }
    }
    return { ok: true, warnings };
  }

  async pdf(projectId) {
    const r = (await this.pool.query('SELECT pdf FROM premium_files WHERE project_id = $1', [projectId])).rows[0];
    if (!r || !r.pdf) throw fail(404, 'Er is nog geen getekend attest.');
    return r.pdf;
  }

  /* ---------- klantmail 'pa' ---------- */
  async _signed(projectId) {
    const f = (await this.pool.query('SELECT * FROM premium_files WHERE project_id = $1', [projectId])).rows[0];
    if (!f || !f.pdf || !['klaar', 'verstuurd'].includes(f.state)) throw fail(409, 'Teken eerst het attest.');
    return f;
  }

  async mailExtra(projectId) {
    const f = await this._signed(projectId); const row = await this._project(projectId);
    const fin = await this.billing.getFinancials(row.deal_id);
    let inv = (await this._invoices(row, fin && fin.totalExcl)).own.filter((i) => i.status !== 'draft');
    if (!inv.length && f.form && f.form.invoiceNumber) inv = [{ number: f.form.invoiceNumber, date: f.form.invoiceDate }]; // zelf gekozen eindfactuur
    const { fmtDate } = require('../mail/mailTemplates');
    const dev = (await this.devices()).find((d) => d.id === f.device_id) || {};
    return {
      premietoestel: f.kind === 'boiler' ? 'warmtepompboiler' : 'warmtepomp',
      facturenlijst: inv.map((i) => `- factuur ${i.number}${i.date ? ` van ${fmt(i.date)}` : ''}`).join('\n') || '- onze eindfactuur',
      eanzin: f.form && f.form.ean ? `Uw EAN-code is ${f.form.ean}.` : 'Uw EAN-code vindt u op de factuur van uw energieleverancier (18 cijfers, begint met 54).',
      fossielzin: f.kind === 'll' && dev.canCool ? '**Extra bewijs nodig:** omdat uw warmtepomp ook kan koelen, moet u aantonen dat uw woning volledig fossielvrij is. Dat kan met een geldig EPC, of met een bewijs dat de gasaansluiting of de stookolietank buiten gebruik is.' : '',
      uiterstedatum: fmtDate(R.addYears(iso(f.invoice_date), 2)),
    };
  }

  async mailAttachments(projectId) {
    const f = await this._signed(projectId);
    if (!f.device_id) throw fail(409, 'Het toestel van dit attest staat niet meer in de lijst.');
    const l = await this.labelFile(f.device_id).catch(() => { throw fail(409, 'Voeg eerst het productlabel toe bij het toestel: de klant heeft het nodig voor zijn aanvraag.'); });
    const ext = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' }[l.type];
    return [{ name: 'Attest aannemer Mijn VerbouwPremie.pdf', contentType: 'application/pdf', contentBytes: f.pdf.toString('base64') },
      { name: `Europees productlabel.${ext}`, contentType: l.type, contentBytes: l.buffer.toString('base64') }];
  }

  async markSent(projectId) { await this.pool.query("UPDATE premium_files SET state = 'verstuurd', sent_at = now() WHERE project_id = $1", [projectId]); }
}

module.exports = { PremiumService, REFRIGERANTS, mergeForm };
