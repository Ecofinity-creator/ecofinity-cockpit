/**
 * Keuringsverslagen: pdf inlezen → bij het juiste project in het klantdossier bewaren (04 Keuring & AREI),
 * gegevens klaarzetten voor de aanmelding in Mijn Fluvius en het verslag naar de klant mailen (klantmail 'kv').
 *
 * Fluvius biedt geen koppeling (API) om installaties aan te melden: de aanmelding zelf gebeurt in het portaal
 * Mijn Fluvius (itsme/eID). De cockpit zet alle velden klaar en houdt bij wat nog moet gebeuren.
 * Het rijksregisternummer wordt hier NOOIT bewaard: het wordt enkel op vraag uit Teamleader gelezen.
 */
const { checkSerials, parseReport, schemaPages, pdfText, extractPages, matchProjects, searchProjects, searchFamily, sameAddress, kindOf } = require('./reportParser');
const { hasRrn, validEan, validRrn, longDate } = require('./inspectionService');

const MAX_MAIL_BYTES = 2.7 * 1024 * 1024; // Microsoft Graph sendMail: max. 4 MB per aanvraag, base64 maakt 1/3 groter
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KIND_LABEL = { laad: 'Laadpaal', pv: 'Zonnepanelen', bat: 'Thuisbatterij' };
const CUSTOMER_RE = /^(contact|company):([A-Za-z0-9-]{1,64})$/; // bewaren bij een klant zonder project
const KINDS = ['laad', 'pv', 'bat', 'ander'];
const FLUVIUS = ['todo', 'done', 'nvt'];
const ASK = ['naam', 'adres', 'ean', 'serienr', 'anders']; // redenen om de keurder een verbeterd verslag te vragen
const fail = (status, message) => Object.assign(new Error(message), { status });
const iso = (d) => (d ? (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10)) : null);
const isPdf = (b) => Buffer.isBuffer(b) && b.length > 100 && b.subarray(0, 1024).includes('%PDF-');
const { MAILS_SQL } = require('./fluviusMail');

const LIST_SQL = `SELECT r.*, ${MAILS_SQL}, COALESCE(p.project_title, q.description, 'Losse keuring') AS project_title, p.deal_id,
    COALESCE(d.customer, q.customer_name) AS customer, COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id,
    COALESCE(d.customer_tl_type, q.customer_tl_type) AS customer_tl_type,
    (SELECT row_to_json(o) FROM (SELECT number, status, invoice_id, invoice_state, invoice_error, invoiced_at FROM loose_orders WHERE id = r.loose_order_id) o) AS loose_order,
    (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = r.project_id AND m.phase_code = 'kv' AND m.status = 'sent' AND m.sent_at >= r.created_at) AS mailed_at,
    (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = r.project_id AND m.phase_code IN ('kr','kh') AND m.status = 'sent') AS asked_at,
    (COALESCE(q.rrn_ok, FALSE) OR q.rrn_pending IS NOT NULL) AS rrn_known, q.rrn_issue,
    (SELECT max(x.id) FROM inspection_report_mails x WHERE x.parsed->>'reportNumber' = r.report_number) AS mail_id,
    (SELECT max(x.ean_asked_at) FROM inspection_report_mails x WHERE x.parsed->>'reportNumber' = r.report_number) AS ean_asked_at,
    (SELECT x.ask_reasons FROM inspection_report_mails x WHERE x.parsed->>'reportNumber' = r.report_number AND x.ean_asked_at IS NOT NULL ORDER BY x.ean_asked_at DESC LIMIT 1) AS ask_reasons,
    EXISTS (SELECT 1 FROM inspection_report_mails x JOIN inspection_report_mails n ON n.parsed->>'reportNumber' = x.parsed->>'reportNumber' AND n.received_at > x.ean_asked_at AND n.state = 'done'
      WHERE x.parsed->>'reportNumber' = r.report_number) AS ask_answered
  FROM inspection_reports r LEFT JOIN projects p ON p.project_id = r.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
  LEFT JOIN inspection_requests q ON q.project_id = r.project_id`;

/** Facturatie van een keuring zonder project: todo | nvt | fout | done. Met project loopt de facturatie via het project (null). */
function invoiceView(r) {
  if (!/^los-/.test(r.project_id)) return null;
  const o = r.loose_order;
  if (o && o.status === 'gefactureerd') return { state: 'done', order: o.number, invoiceId: o.invoice_id || null, at: o.invoiced_at };
  if (o && o.status !== 'geannuleerd') return { state: 'fout', order: o.number, error: o.invoice_error || null };
  return { state: r.invoice_state === 'nvt' ? 'nvt' : 'todo' };
}

function view(r) {
  return {
    id: Number(r.id), projectId: r.project_id, customer: r.customer || 'Onbekende klant', projectTitle: r.project_title,
    customerTlId: r.customer_tl_id || null, customerTlType: r.customer_tl_type || null,
    fileName: r.file_name, webUrl: r.web_url || null, hasSchema: !!r.schema_item_id,
    reportNumber: r.report_number, inspectionDate: iso(r.inspection_date), validUntil: iso(r.valid_until), result: r.result,
    organism: r.organism, organismVat: r.organism_vat, ean: r.ean, kind: r.kind, brand: r.brand, model: r.model, serial: r.serial,
    commissioningDate: iso(r.inspection_date), powerKva: r.power_kva == null ? null : Number(r.power_kva), plateKw: r.plate_kw == null ? null : Number(r.plate_kw),
    devices: r.devices || [], serialCheck: checkSerials({ ...r, devices: r.devices || [] }),
    fluvius: r.fluvius_status, fluviusAt: r.fluvius_at || null, fluviusBy: r.fluvius_by || null, fluviusRef: r.fluvius_ref || null, fluviusMails: r.fluvius_mails || [],
    rrnOk: !!r.rrn_known || r.customer_tl_type === 'company', rrnIssue: r.rrn_known ? null : r.rrn_issue || null, askedAt: r.asked_at || null, eanCheck: r.ean_check || null, eanTl: r.ean_tl || null,
    noProject: /^los-/.test(r.project_id), invoice: invoiceView(r),
    mailId: r.mail_id ? Number(r.mail_id) : null, eanAskedAt: r.ean_asked_at || null,
    // vraag aan de keurder nog open? Enkel om de EAN gevraagd en die klopt intussen: niets meer te wachten
    askOpen: !!r.ean_asked_at && !r.ask_answered && !(r.ean_check === 'ok' && (r.ask_reasons || 'ean') === 'ean'),
    mailedAt: r.mailed_at || null, createdAt: r.created_at, createdBy: r.created_by || null,
  };
}

class InspectionReportService {
  constructor({ pool, documents, inspections = null, client = null, notes = null, mailbox = null, compose = null, mailer = null, orders = null, readPdf = pdfText, split = extractPages }) {
    Object.assign(this, { pool, documents, inspections, client, notes, mailbox, compose, mailer, orders, readPdf, split });
    this._nrCache = new Map(); this._nrTodo = new Set(); this._nrBusy = null;
    if (this.mailbox) this.mailbox.finished = (nrs) => this._finished(nrs);
  }

  /* ---------- inlezen ---------- */
  async _candidates() {
    return (await this.pool.query(
      `SELECT p.project_id, p.project_title AS title, d.customer, COALESCE(p.cockpit_phase_code, p.current_phase_code) AS phase,
              COALESCE(q.chosen_day, q.proposed_day) AS day, FALSE AS standalone, p.closed, d.customer_tl_id, FALSE AS has_report
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN inspection_requests q ON q.project_id = p.project_id
       UNION ALL
       SELECT q.project_id, COALESCE(q.description, 'Losse keuring'), q.customer_name, NULL, COALESCE(q.chosen_day, q.proposed_day), TRUE, FALSE, q.customer_tl_id, EXISTS (SELECT 1 FROM inspection_reports r WHERE r.project_id = q.project_id)
         FROM inspection_requests q WHERE q.standalone`)).rows
      .map((c) => ({ projectId: c.project_id, title: c.title, customer: c.customer, phase: c.phase, day: iso(c.day), standalone: !!c.standalone, closed: !!c.closed, customerTlId: c.customer_tl_id || null, hasReport: !!c.has_report }))
      // een al verwerkte losse keuring is geen project om nog een verslag bij te bewaren
      .filter((c) => !(c.standalone && c.hasReport));
  }

  /** Klant in Teamleader met hetzelfde adres als op het verslag (naam mag wat afwijken: "Pieter" / "Piet"). */
  async _findByAddress(parsed) {
    if (!this.client || !parsed || !parsed.owner || !parsed.address) return null;
    const { searchCustomers } = require('../teamleader/customerSearch');
    // achternaam alleen vangt ook roepnamen op; op het verslag staat de voornaam meestal achteraan
    const w = parsed.owner.split(/\s+/).filter(Boolean);
    const terms = [...new Set([parsed.owner, w.length > 1 ? w.slice(0, -1).join(' ') : null, w.length > 1 ? w.slice(1).join(' ') : null, ...parsed.owner.split(/\s+-\s+/)].filter((t) => t && t.trim().length > 2))].slice(0, 5);
    for (const t of terms) {
      // eslint-disable-next-line no-await-in-loop
      const { results, errors } = await searchCustomers(this.client, t);
      const hit = results.filter((c) => sameAddress(c.address, parsed.address));
      if (hit.length === 1) return { type: hit[0].type, id: hit[0].id, name: hit[0].name };
      if (hit.length > 1) return null; // meerdere klanten op dat adres: zelf kiezen
      if (!results.length && errors.length >= 2) throw new Error(errors[0]);
    }
    return null;
  }

  /** Adresvoorstel toevoegen aan de keuzelijst. Heeft die klant al projecten en past er geen duidelijk, dan kiest de gebruiker zelf. */
  _withCustomer(match, tl, parsed, all) {
    if (!tl || match.suggested) return match;
    const own = all.filter((c) => (c.customerTlId ? c.customerTlId === tl.id : String(c.customer || '').trim().toLowerCase() === tl.name.trim().toLowerCase()));
    const item = (c) => ({ projectId: c.projectId, title: c.closed ? `${c.title} (afgesloten)` : c.title, customer: c.customer, likely: true });
    const self = { projectId: `${tl.type}:${tl.id}`, title: 'zonder project (zelfde adres)', customer: tl.name, likely: true };
    const sameKind = parsed.kind ? own.filter((c) => kindOf(c.title) === parsed.kind) : [];
    const suggested = sameKind.length === 1 ? sameKind[0].projectId : !own.length ? self.projectId : null; // al projecten bij deze klant: zelf kiezen, anders wordt een keuring die in een project zit apart gefactureerd
    const first = [...own.map(item), self]; const ids = new Set(first.map((c) => c.projectId));
    return { suggested, candidates: [...first, ...match.candidates.filter((c) => !ids.has(c.projectId))] };
  }

  /** Map lezen + voor verslagen zonder duidelijk project de klant op adres zoeken (één keer, zonder resultaat na een dag opnieuw). */
  scan() { if (!this._scanning) this._scanning = this._scan().finally(() => { this._scanning = null; }); return this._scanning; }

  async _scan() {
    const out = await this.mailbox.scan();
    try {
      const rows = (await this.mailbox.pending()).filter((m) => m.readable && !m.tl_match && (!m.tl_checked_at || Date.now() - new Date(m.tl_checked_at).getTime() > 864e5));
      const all = rows.length ? await this._candidates() : [];
      for (const m of rows) {
        if (this._match(m.parsed || {}, all).suggested) continue;
        // eslint-disable-next-line no-await-in-loop
        const tl = await this._findByAddress(m.parsed);
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE inspection_report_mails SET tl_match = $2, tl_checked_at = now() WHERE id = $1', [m.id, tl ? JSON.stringify(tl) : null]);
      }
    } catch (e) { console.warn('[keuringsverslagen] klant zoeken op adres:', e.message); }
    return out;
  }

  /** Voorstel + keuzelijst; afgesloten projecten enkel als de (achter)naam van de eigenaar erin staat. Zelfde achternaam gaat voor op enkel dezelfde voornaam. */
  _match(parsed, all) {
    const m = matchProjects(parsed, all);
    const list = m.candidates.filter((c) => !c.closed || c.nameFull || c.sameFamily);
    const family = list.some((c) => c.nameFull || c.sameFamily);
    if (family) list.sort((a, b) => Number(b.nameFull || b.sameFamily) - Number(a.nameFull || a.sameFamily) || b.score - a.score);
    return { suggested: m.sure ? m.candidates[0].projectId : null,
      candidates: list.map(({ projectId, title, customer, score, closed, nameFull, sameFamily }) => ({ projectId, title: closed ? `${title} (afgesloten)` : title, customer, likely: family ? !!(nameFull || sameFamily) : score > 0 })) };
  }

  /** Klant zoeken op naam: alle projecten (ook afgesloten) + klanten in Teamleader (ook zonder project). */
  async search(q) {
    const term = String(q || '').trim().slice(0, 80);
    if (term.length < 2) return { projects: [], customers: [], error: null };
    const all = await this._candidates(); const hits = searchProjects(term, all);
    const projects = (hits.length ? hits : searchFamily(term, all)).map((c) => ({ projectId: c.projectId, customer: c.customer, title: c.title, closed: c.closed }));
    let customers = []; let error = null;
    if (this.client) {
      const { results, errors } = await require('../teamleader/customerSearch').searchCustomers(this.client, term);
      customers = results.map((r) => ({ projectId: `${r.type}:${r.id}`, customer: r.name, company: r.type === 'company', address: r.address, suggested: !!r.suggested }));
      if (!results.length && errors.length >= 2) error = 'Zoeken in Teamleader lukte niet. Probeer zo dadelijk opnieuw.';
    }
    return { projects, near: !hits.length && projects.length > 0, customers, error };
  }

  /** Leest de pdf en stelt een project voor. Bewaart niets. */
  async read(buffer) {
    if (!isPdf(buffer)) throw fail(400, 'Dit is geen pdf-bestand.');
    let text;
    try { text = await this.readPdf(buffer); } catch (e) { throw fail(422, 'Deze pdf kon niet gelezen worden.'); }
    const parsed = parseReport(text);
    const all = await this._candidates();
    let m = this._match(parsed, all);
    if (!m.suggested) m = this._withCustomer(m, await this._findByAddress(parsed).catch(() => null), parsed, all);
    const dup = parsed.reportNumber ? (await this.pool.query('SELECT project_id FROM inspection_reports WHERE report_number = $1 LIMIT 1', [parsed.reportNumber])).rows[0] : null;
    return { parsed, ...m, duplicateOf: dup ? dup.project_id : null, readable: text.replace(/-- \d+ of \d+ --/g, '').trim().length > 50 };
  }

  /** Map "Keuring & AREI" van het project; een losse keuring krijgt een eigen map onder de klant. */
  async _folder(projectId) {
    const { driveId } = await this.documents.drive();
    const settings = await this.documents.getSettings();
    const sub = settings.subfolders.find((s) => /keuring/i.test(s)) || 'Keuring & AREI';
    let base;
    if (/^los-/.test(projectId)) {
      const q = (await this.pool.query('SELECT customer_name, description, chosen_day, proposed_day FROM inspection_requests WHERE project_id = $1 AND standalone', [projectId])).rows[0];
      if (!q) throw fail(404, 'Losse keuring niet gevonden.');
      const { safeName } = require('../documents/documentService');
      const cust = await this.documents._ensureChild(driveId, (await this.documents._rootFolder()).id, safeName(q.customer_name, 'Onbekende klant'));
      base = await this.documents._ensureChild(driveId, cust.id, safeName(`${iso(q.chosen_day || q.proposed_day) || ''} ${q.description || 'Losse keuring'}`.trim()));
    } else base = await this.documents.ensureProjectFolder(projectId);
    return this.documents._ensureChild(driveId, base.id, sub);
  }

  /** Bewaren in het dossier + gegevens klaarzetten. De pdf wordt hier opnieuw gelezen (niets uit de browser vertrouwd). */
  async save(target, buffer, ctx = {}) {
    const m = CUSTOMER_RE.exec(String(target || ''));
    if (!m) return this._save(target, buffer, ctx);
    if (!this.documents || !this.documents.configured) throw fail(503, 'De koppeling met de documenten (SharePoint) is nog niet ingesteld.');
    if (!isPdf(buffer)) throw fail(400, 'Dit is geen pdf-bestand.');
    let p;
    try { p = parseReport(await this.readPdf(buffer)); } catch (e) { throw fail(422, 'Deze pdf kon niet gelezen worden.'); }
    const pid = await this.inspections.createInspected({ type: m[1], id: m[2], day: p.inspectionDate, description: KIND_LABEL[p.kind] || 'Installatie', author: ctx.author });
    try { return await this._save(pid, buffer, ctx); } catch (e) {
      // niets half achterlaten, tenzij het verslag er al bij hoort
      await this.pool.query('DELETE FROM inspection_requests WHERE project_id = $1 AND standalone AND NOT EXISTS (SELECT 1 FROM inspection_reports r WHERE r.project_id = $1)', [pid]).catch(() => {});
      throw e;
    }
  }

  async _save(projectId, buffer, { author = null, user = null, replace = false, noFluvius = false } = {}) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De koppeling met de documenten (SharePoint) is nog niet ingesteld.');
    if (!isPdf(buffer)) throw fail(400, 'Dit is geen pdf-bestand.');
    const known = (await this._candidates()).find((c) => c.projectId === projectId);
    if (!known) throw fail(404, 'Project niet gevonden.');
    let text;
    try { text = await this.readPdf(buffer); } catch (e) { throw fail(422, 'Deze pdf kon niet gelezen worden.'); }
    const p = parseReport(text);
    const old = p.reportNumber ? (await this.pool.query('SELECT id, project_id FROM inspection_reports WHERE report_number = $1', [p.reportNumber])).rows[0] : null;
    if (old && replace && old.project_id !== projectId) throw fail(409, 'Het vorige verslag hoort bij een ander project.');
    if (old && !replace) {
      throw fail(409, `Verslag ${p.reportNumber} zit al in de cockpit.`);
    }
    const label = [p.inspectionDate, p.reportNumber || 'zonder nummer', old ? 'verbeterd' : null].filter(Boolean).join(' ');
    const folder = await this._folder(projectId);
    const item = await this.documents.upload(folder.id, `Keuringsverslag ${label}.pdf`, buffer, user);
    let schema = null; const warnings = [];
    const pages = schemaPages(text, p.reportNumber);
    if (pages.length) {
      try { schema = await this.documents.upload(folder.id, `Eendraadschema ${label}.pdf`, await this.split(buffer, pages), user); } catch (e) { warnings.push(`Schema's niet apart bewaard: ${e.message}`); }
    }
    const kind = p.kind || kindOf(known.title) || 'ander';
    // laadpunt: vermogen van het toestel zelf, los van de zekering; batterij/zonnepanelen: de omvormer(s) op het verslag
    const powerKva = kind === 'laad' ? p.plateKw : p.inverterKva;
    // verbeterd verslag van de keurder: bestand en gegevens vervangen, wat zelf ingevuld werd (vermogen, Fluvius) blijft
    const r = old ? await this.pool.query(
      `UPDATE inspection_reports SET file_name = $2, item_id = $3, web_url = $4, schema_item_id = COALESCE($5, schema_item_id), inspection_date = COALESCE($6, inspection_date), commissioning_date = COALESCE($6, commissioning_date),
         valid_until = COALESCE($7, valid_until), result = COALESCE($8, result), ean = $9, serial = COALESCE($10, serial), devices = $11, power_kva = COALESCE(power_kva, $12), created_at = now() WHERE id = $1 RETURNING id`,
      [old.id, item.name, item.id, item.webUrl, schema ? schema.id : null, p.inspectionDate, p.validUntil, p.result, p.ean, p.serial, JSON.stringify(p.devices), powerKva]) : await this.pool.query(
      `INSERT INTO inspection_reports (project_id, file_name, item_id, web_url, schema_item_id, report_number, inspection_date, valid_until, result, organism, organism_vat,
         ean, kind, brand, model, serial, plate_kw, fluvius_status, created_by, commissioning_date, power_kva, devices)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
      [projectId, item.name, item.id, item.webUrl, schema ? schema.id : null, p.reportNumber, p.inspectionDate, p.validUntil, p.result, p.organism, p.organismVat,
        p.ean, kind, p.brand, p.model, p.serial, p.plateKw, kind === 'ander' || noFluvius ? 'nvt' : 'todo', author, p.inspectionDate, powerKva, JSON.stringify(p.devices)]);
    for (const x of checkSerials({ ...p, kind }).issues) warnings.push(`${x.text} Vergelijk met het kenplaatje voor je aanmeldt.`);
    if (p.eanInvalid) warnings.push('De EAN op het verslag klopt niet (controlecijfer). Vraag de keurder om een verbeterd verslag.');
    await this._ensureCustomer(projectId).catch((e) => warnings.push(`Klant niet gevonden in Teamleader: ${e.message}`));
    if (p.result === 'conform' && this.inspections) await this.inspections.ensureInspected(projectId, p.inspectionDate).catch((e) => warnings.push(`Keuringsaanvraag: ${e.message}`));
    if (this.inspections) await this.inspections.checkKnown(projectId);
    await this.checkEan(r.rows[0].id).catch((e) => warnings.push(`EAN niet vergeleken met Teamleader: ${e.message}`));
    await this._note(projectId, `🔎 Keuringsverslag ${p.reportNumber || ''} (${p.result || 'resultaat niet herkend'}) ${old ? 'vervangen door de verbeterde versie' : 'bewaard'} in het klantdossier.`);
    return { report: await this.get(r.rows[0].id), warnings };
  }

  /** Eerder bewaarde verslagen: toestellen en vermogen alsnog uit de pdf in het dossier halen. Zelf ingevulde waarden blijven. */
  async fillDevices(max = 10) {
    if (!this.documents || !this.documents.configured || this._filling) return 0;
    this._filling = true; let n = 0;
    try {
      const rows = (await this.pool.query('SELECT id, item_id, kind FROM inspection_reports WHERE devices IS NULL AND item_id IS NOT NULL ORDER BY id DESC LIMIT $1', [max])).rows;
      for (const r of rows) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const p = parseReport(await this.readPdf(await this.documents.readFile(r.item_id)));
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('UPDATE inspection_reports SET devices = $2, power_kva = COALESCE(power_kva, $3) WHERE id = $1', [r.id, JSON.stringify(p.devices), r.kind === 'laad' ? null : p.inverterKva]);
          n += 1;
        } catch (e) { console.warn(`[keuringsverslag] ${r.id} toestellen uitlezen:`, e.message); }
      }
    } finally { this._filling = false; }
    return n;
  }

  /** Oudere deals kennen hun klant in Teamleader nog niet: één keer opzoeken en bewaren. */
  async _ensureCustomer(projectId) {
    if (!this.client || /^los-/.test(projectId)) return;
    const d = (await this.pool.query('SELECT d.deal_id, d.customer_tl_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [projectId])).rows[0];
    if (!d || d.customer_tl_id) return;
    const deal = (await this.client.call('deals.info', { id: d.deal_id })).data || {};
    const c = deal.lead && deal.lead.customer;
    if (c && c.id) await this.pool.query('UPDATE deals SET customer_tl_id = $2, customer_tl_type = $3 WHERE deal_id = $1', [d.deal_id, c.id, c.type]);
  }

  /** Klantfiche (naam, EAN) van een project, losse keuring of klant ("contact:…"); null zonder gekende klant. */
  async _customerOf(target) {
    const m = await this._customerRef(target);
    return m ? this.inspections.readCustomer(m[1], m[2]) : null;
  }

  async _customerRef(target) {
    if (!target || !this.inspections) return null;
    let m = CUSTOMER_RE.exec(target);
    if (!m) {
      await this._ensureCustomer(target);
      const r = (await this.pool.query(`SELECT COALESCE(d.customer_tl_id, q.customer_tl_id) AS id, COALESCE(d.customer_tl_type, q.customer_tl_type) AS type
        FROM (SELECT $1::text AS pid) t LEFT JOIN projects p ON p.project_id = t.pid LEFT JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN inspection_requests q ON q.project_id = t.pid`, [target])).rows[0];
      if (!r || !r.id) return null;
      m = [null, r.type === 'company' ? 'company' : 'contact', r.id];
    }
    return m;
  }

  /**
   * Is het rijksregisternummer (bedrijf: btw-nummer) van deze klanten gekend? Enkel ja/nee, nooit het nummer zelf.
   * Nakijken in Teamleader gebeurt op de achtergrond: pending = nog bezig, vraag straks opnieuw.
   */
  numbersKnown(targets) {
    const c = this._nrCache; const now = Date.now(); const out = {}; const companies = []; let pending = false;
    for (const t of new Set(targets)) {
      const hit = c.get(t);
      if (hit && now - hit.at < (hit.known ? 6 * 3600e3 : 5 * 60e3)) { out[t] = hit.known; if (hit.company) companies.push(t); }
      else { pending = true; this._nrTodo.add(t); }
    }
    if (pending && !this._nrBusy) this._nrBusy = this._checkNumbers().finally(() => { this._nrBusy = null; });
    return { known: out, companies, pending };
  }

  async _checkNumbers() {
    while (this._nrTodo.size) {
      const [t] = this._nrTodo; let known = null; let company = /^company:/.test(t); // known null = niet kunnen nakijken
      try {
        // eslint-disable-next-line no-await-in-loop
        const m = await this._customerRef(t); company = !!m && m[1] === 'company';
        // eslint-disable-next-line no-await-in-loop
        const q = company || CUSTOMER_RE.test(t) ? null : (await this.pool.query('SELECT (rrn_pending IS NOT NULL) AS known FROM inspection_requests WHERE project_id = $1', [t])).rows[0];
        if (q && q.known) known = true;
        else {
          // eslint-disable-next-line no-await-in-loop
          const tl = m ? await this.inspections.readCustomer(m[1], m[2]) : null;
          if (tl) known = company ? !!tl.vat : hasRrn(tl.rrn); // bedrijf: btw-nummer volstaat, geen rijksregisternummer nodig
        }
      } catch (e) { console.warn('[keuringsverslagen] nummer klant nakijken:', e.message); }
      this._nrCache.set(t, { known, company, at: Date.now() }); this._nrTodo.delete(t);
    }
  }

  /* ---------- keurder vragen om een verbeterd verslag (EAN, naam, adres of iets anders) ---------- */
  /** Wat er volgens de cockpit fout is, zonder keuze van de gebruiker. */
  static askReasons(p, known) {
    const why = !p.ean || (known && known !== p.ean) ? ['ean'] : [];
    if (checkSerials(p).issues.length) why.push('serienr');
    return why.length ? why : ['naam'];
  }

  async correctionPreview(mailId, target = null, reasons = null) {
    const row = await this.mailbox.row(mailId);
    let p = row.parsed || {};
    if (row.attachment_name && (p.eanOnReport === undefined || p.devices === undefined)) { try { p = parseReport(await this.readPdf(await this.mailbox.pdf(mailId))); } catch (e) { /* mail kan verplaatst zijn: verder met wat we weten */ } }
    let tl = null; let failed = false; const notes = [];
    try { tl = await this._customerOf(target); } catch (e) { failed = true; notes.push(`Klant niet opgezocht in Teamleader: ${e.message}`); }
    const known = tl && tl.ean ? validEan(tl.ean) : null;
    const why = Array.isArray(reasons) && reasons.length ? ASK.filter((x) => reasons.includes(x)) : InspectionReportService.askReasons(p, known);
    if (!why.length) throw fail(400, 'Kies wat er fout is op het verslag.');
    // doorgestuurde mail: niet naar onszelf antwoorden, wel naar de keurder die de andere verslagen stuurt
    const own = (a) => !a || /@ecofinity\.eu$/i.test(a);
    let to = row.from_address;
    if (own(to)) {
      const f = (await this.pool.query("SELECT from_address FROM inspection_report_mails WHERE readable AND from_address !~* '@ecofinity\\.eu$' AND from_address <> '' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1")).rows[0];
      to = f ? f.from_address : ''; if (to) notes.push('Deze mail was doorgestuurd: kijk het adres van de keurder na.');
    }
    const lines = [];
    if (why.includes('naam')) {
      if (!target) notes.push('Kies eerst de klant in de lijst, dan komt zijn naam uit Teamleader in de mail.');
      lines.push(`${p.owner ? `Op het verslag staat als naam van de klant "${p.owner}", maar dat is niet correct.` : 'De naam van de klant op het verslag is niet correct.'} De juiste naam is: **${(tl && tl.name) || '[naam invullen]'}**`);
    }
    if (why.includes('adres')) lines.push(`${p.address ? `Op het verslag staat als adres "${p.address}", maar dat is niet correct.` : 'Het adres op het verslag is niet correct.'} Het juiste adres is: **[adres invullen]**`);
    if (why.includes('ean')) {
      if (!known && !failed && (target || !why.includes('naam'))) notes.push(target ? 'In Teamleader staat geen geldige EAN voor deze klant: vul ze zelf aan in de tekst als je ze kent.' : 'Kies eerst de klant, dan komt zijn EAN uit Teamleader mee in de mail.');
      const what = p.ean && known === p.ean ? `De EAN-code op het verslag (${p.ean}) is niet correct.`
        : p.ean ? (known ? `Op het verslag staat EAN ${p.ean}, maar volgens onze gegevens is dat niet de EAN van deze klant.` : `De EAN-code op het verslag (${p.ean}) is volgens ons niet correct.`)
          : p.eanOnReport ? `De EAN-code op het verslag (${p.eanOnReport}) is niet correct.` : p.eanInvalid ? 'De EAN-code op het verslag is niet correct.' : 'Op het verslag ontbreekt de EAN-code.';
      lines.push(`${what} ${known && known !== p.ean ? `De juiste EAN-code is: **${known}**` : 'Kan u de EAN-code nakijken?'} Zonder correcte EAN-code kunnen wij de installatie niet aanmelden bij Fluvius.`);
    }
    if (why.includes('serienr')) {
      const bad = checkSerials(p).issues;
      for (const x of bad.length ? bad : [{ role: 'toestel', serial: null }]) {
        const what = `${x.role}${x.brand || x.model ? ` (${[x.brand, x.model].filter(Boolean).join(' ')})` : ''}`;
        lines.push(`${x.serial ? `Het serienummer van de ${what} is niet correct. Op het verslag staat ${x.serial}.` : bad.length ? `Op het verslag ontbreekt het serienummer van de ${what}.` : 'Een serienummer op het verslag is niet correct.'} Op het kenplaatje staat: **[serienummer invullen]**`);
      }
    }
    if (why.includes('anders')) lines.push('[aanpassing invullen]');
    const who = [p.owner, p.address].filter(Boolean).join(', ');
    const subj = String(row.subject || `Keuringsverslag ${p.reportNumber || ''}`).replace(/^\s*((re|fw|fwd|doorst|antw)\s*:\s*)+/i, '').trim();
    return { to: to ? [to] : [], subject: `RE: ${subj}`.slice(0, 200), note: notes.join(' ') || null, knownEan: known, reasons: why, askedAt: row.ean_asked_at || null,
      body: `Beste,\n\nBedankt voor het verslag${p.reportNumber ? ` ${p.reportNumber}` : ''}${who ? ` (${who})` : ''}.\n\n${lines.join('\n\n')}\n\n`
        + 'Kan u het verslag aanpassen en ons de verbeterde versie bezorgen?\n\nAlvast bedankt!' };
  }

  async sendCorrection(mailId, { to, subject, body, reasons }, author = null) {
    const row = await this.mailbox.row(mailId);
    if (!this.mailer || !this.mailer.configured || !this.compose) throw fail(503, 'Mailen is nog niet ingesteld.');
    const rcpt = String(to || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
    if (!rcpt.length || rcpt.length > 5 || rcpt.some((a) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a))) throw fail(400, 'Ongeldig e-mailadres.');
    const s = String(subject || '').trim().slice(0, 200); const b = String(body || '').trim().slice(0, 8000);
    if (!s || !b) throw fail(400, 'Onderwerp en tekst zijn verplicht.');
    if (/\[(naam|adres|serienummer|aanpassing) invullen\]/.test(b)) throw fail(400, 'Vul eerst aan wat tussen [haakjes] staat.');
    const mail = await this.compose(b);
    const when = row.received_at ? new Date(row.received_at).toLocaleDateString('nl-BE', { timeZone: 'Europe/Brussels' }) : '';
    const e = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const quote = `<div style="margin-top:18px;padding:8px 0 0 10px;border-left:2px solid #ccc;color:#666;font-family:Arial,sans-serif;font-size:12px">Antwoord op uw mail${when ? ` van ${e(when)}` : ''}: "${e(row.subject)}"${row.attachment_name ? `<br>Bijlage: ${e(row.attachment_name)}` : ''}</div>`;
    // het verbeterde verslag komt terug in de mailbox waar de verslagen toekomen
    await this.mailer.send({ to: rcpt, subject: s, html: mail.html + quote, attachments: mail.attachments, replyTo: this.mailbox.mailbox, inReplyTo: /^<.+>$/.test(row.message_key) ? row.message_key : null });
    await this.pool.query('UPDATE inspection_report_mails SET ean_asked_at = now(), ean_asked_by = $2, ask_reasons = $3 WHERE message_key = $1', [row.message_key, author, ASK.filter((x) => Array.isArray(reasons) && reasons.includes(x)).join(',') || 'ean']);
    return { ok: true, to: rcpt };
  }

  /**
   * EAN van het verslag vergelijken met de klantfiche. Nog geen EAN in Teamleader: invullen.
   * Een andere EAN wordt NOOIT stil overschreven (klant met twee adressen, tikfout van de keurder): de gebruiker kiest.
   */
  async checkEan(id) {
    const r = await this._row(id);
    if (!this.inspections || !r.customer_tl_id) return null;
    const tl = await this.inspections.readCustomer(r.customer_tl_type, r.customer_tl_id);
    if (!tl) return null;
    const cur = tl.ean ? tl.ean.replace(/\D/g, '') : null;
    let check = null;
    if (r.ean && !cur) { await this.inspections.writeEan(r.customer_tl_type, r.customer_tl_id, r.ean); check = 'ok'; }
    else if (r.ean) check = cur === r.ean ? 'ok' : 'diff';
    else if (cur) check = 'diff';
    await this.pool.query('UPDATE inspection_reports SET ean_check = $2, ean_tl = $3 WHERE id = $1', [id, check, check === 'diff' ? cur : null]);
    if (check === 'ok') await this.pool.query('UPDATE inspection_requests SET ean_ok = TRUE, ean_pending = NULL WHERE project_id = $1', [r.project_id]);
    return check;
  }

  /** Verschil in EAN oplossen: 'verslag' → klantfiche aanpassen; 'teamleader' → EAN van de klantfiche overnemen. */
  async resolveEan(id, use) {
    const r = await this._row(id);
    if (use === 'verslag') {
      if (!r.ean) throw fail(409, 'Er staat geen geldige EAN bij dit verslag.');
      await this.inspections.writeEan(r.customer_tl_type, r.customer_tl_id, r.ean);
    } else if (use === 'teamleader') {
      const e = validEan(r.ean_tl);
      if (!e) throw fail(409, 'De EAN in Teamleader klopt niet (18 cijfers, begint met 54).');
      await this.pool.query('UPDATE inspection_reports SET ean = $2 WHERE id = $1', [id, e]);
    } else throw fail(400, 'Ongeldige keuze.');
    await this.checkEan(id);
    return this.get(id);
  }

  /* ---------- mailmap "Nog te verwerken keuringen" ---------- */
  async mails({ scan = false } = {}) {
    if (!this.mailbox || !this.mailbox.configured) return { configured: false, mails: [] };
    // klanten zoeken op adres kan bij veel verslagen minuten duren: niet op wachten
    if (scan) { await this.mailbox.scan(); this.scan().catch(() => {}); }
    const rows = await this.mailbox.pending();
    const all = rows.length ? await this._candidates() : [];
    const have = new Map((await this.pool.query('SELECT report_number, project_id, ean FROM inspection_reports WHERE report_number IS NOT NULL')).rows.map((x) => [x.report_number, x]));
    const asked = new Map((await this.pool.query("SELECT parsed->>'reportNumber' AS nr, max(ean_asked_at) AS at FROM inspection_report_mails WHERE ean_asked_at IS NOT NULL GROUP BY 1")).rows.map((x) => [x.nr, x.at]));
    // verbeterde versie van een bewaard verslag: andere EAN, of toegekomen nadat we de keurder iets lieten aanpassen
    const better = (m, p) => { const h = p.reportNumber && have.get(p.reportNumber); return h && ((p.ean && h.ean !== p.ean) || (asked.get(p.reportNumber) && new Date(m.received_at) > new Date(asked.get(p.reportNumber)))) ? h.project_id : null; };
    // keuze bij een eerdere mail met hetzelfde verslag geldt ook voor de verbeterde versie
    const chosen = new Map((await this.pool.query("SELECT parsed->>'reportNumber' AS nr, chosen FROM inspection_report_mails WHERE chosen IS NOT NULL AND parsed->>'reportNumber' IS NOT NULL ORDER BY received_at")).rows.map((x) => [x.nr, x.chosen]));
    const s = this.mailbox.lastScan;
    return { configured: true, folder: this.mailbox.folder, doneFolder: this.mailbox.doneFolder, moveError: this.mailbox.moveError, mailbox: this.mailbox.mailbox, lastScan: s ? { at: s.at, mails: s.mails, errors: s.errors } : null,
      mails: rows.map((m) => {
        const p = m.parsed || {}; const match = this._withChoice(this._withCustomer(this._match(p, all), m.tl_match, p, all), m.chosen || (p.reportNumber && chosen.get(p.reportNumber)), all);
        return { id: Number(m.id), subject: m.subject, from: m.from_address, receivedAt: m.received_at, webLink: m.web_link, fileName: m.attachment_name || null, recognised: m.readable,
          parsed: p, serialIssues: m.readable ? checkSerials(p).issues.map((x) => x.text) : [], suggested: match.suggested, likely: match.candidates.filter((c) => c.likely), duplicate: !!(p.reportNumber && have.has(p.reportNumber)), eanAskedAt: m.ean_asked_at || null,
          // verbeterde versie van een verslag dat al bewaard is
          replaces: better(m, p),
          // er staat een nieuwere mail met hetzelfde verslag
          outdated: !!p.reportNumber && rows.some((o) => o !== m && o.message_key !== m.message_key && (o.parsed || {}).reportNumber === p.reportNumber && new Date(o.received_at) > new Date(m.received_at)) };
      }) };
  }

  /** Zelf gekozen klant/project onthouden (leeg = keuze wissen); geldt ook voor een verbeterde versie van hetzelfde verslag. */
  async chooseMail(mailId, choice) {
    const row = await this.mailbox.row(mailId);
    const c = choice && choice.projectId ? { projectId: choice.projectId, customer: String(choice.customer || '').slice(0, 200), title: String(choice.title || '').slice(0, 200) } : null;
    const nr = (row.parsed || {}).reportNumber || null;
    await this.pool.query("UPDATE inspection_report_mails SET chosen = $2 WHERE id = $1 OR ($3::text IS NOT NULL AND parsed->>'reportNumber' = $3)", [mailId, c ? JSON.stringify(c) : null, nr]);
    return { ok: true };
  }

  /** Keuze van de gebruiker gaat voor op het voorstel; een project dat niet meer bestaat telt niet. */
  _withChoice(match, chosen, all) {
    if (!chosen || !chosen.projectId) return match;
    const p = all.find((c) => c.projectId === chosen.projectId);
    if (!p && !CUSTOMER_RE.test(chosen.projectId)) return match;
    const item = p ? { projectId: p.projectId, title: p.closed ? `${p.title} (afgesloten)` : p.title, customer: p.customer, likely: true } : { ...chosen, title: chosen.title || 'zonder project', likely: true };
    return { suggested: item.projectId, candidates: [item, ...match.candidates.filter((c) => c.projectId !== item.projectId)] };
  }

  async saveMail(mailId, projectId, ctx) {
    const row = await this.mailbox.row(mailId);
    if (!['new', 'unknown'].includes(row.state)) throw fail(409, 'Deze mail is al verwerkt.');
    return this._mailDone(row, mailId, await this.save(projectId, await this.mailbox.pdf(mailId), ctx));
  }

  /** Zelf gekozen pdf bij een mail waar geen (bruikbare) pdf in zit: bewaren en de mail afwerken. */
  async saveForMail(mailId, target, buffer, ctx) {
    const row = await this.mailbox.row(mailId);
    if (!['new', 'unknown'].includes(row.state)) throw fail(409, 'Deze mail is al verwerkt.');
    return this._mailDone(row, mailId, await this.save(target, buffer, ctx));
  }

  async _mailDone(row, mailId, out) {
    await this.mailbox.setState(mailId, 'done');
    // oudere mails met hetzelfde verslag (de foute versie) zijn hiermee ook afgehandeld
    const nr = out.report && out.report.reportNumber;
    if (nr) {
      const older = (await this.pool.query("UPDATE inspection_report_mails SET state = 'done' WHERE parsed->>'reportNumber' = $1 AND state = 'new' AND received_at < $2 RETURNING message_key, graph_id", [nr, row.received_at])).rows;
      // eslint-disable-next-line no-await-in-loop
      for (const o of older) await this.mailbox.moveIfDone(o.message_key, o.graph_id);
    }
    if (!(await this.mailbox.moveIfDone(row.message_key, row.graph_id)) && this.mailbox.moveError) out.warnings.push(this.mailbox.moveError);
    return out;
  }

  /** Zelfde regel als "volledig afgewerkt" in de lijst: Fluvius in orde, gemaild naar de klant, factuur geregeld en geen verbeterd verslag meer te verwachten. */
  async _finished(numbers) {
    const nrs = [...new Set(numbers.filter(Boolean))];
    if (!nrs.length) return true; // verslag zonder leesbaar nummer: niet op te volgen
    const rows = (await this.pool.query(`${LIST_SQL} WHERE r.report_number = ANY($1)`, [nrs])).rows.map(view);
    return nrs.every((nr) => rows.some((r) => r.reportNumber === nr))
      && rows.every((r) => r.fluvius !== 'todo' && !!r.mailedAt && !r.askOpen && !(r.invoice && ['todo', 'fout'].includes(r.invoice.state)));
  }

  async ignoreMail(mailId) { await this.mailbox.row(mailId); await this.mailbox.setState(mailId, 'ignored'); return { ok: true }; }

  async _note(projectId, text) {
    if (!this.notes) return;
    const d = (await this.pool.query('SELECT deal_id FROM projects WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] }))).rows[0];
    if (d && d.deal_id) await this.notes.addDealNote(d.deal_id, text).catch(() => {});
  }

  /* ---------- lijst en gegevens ---------- */
  async list() {
    const rows = (await this.pool.query(`${LIST_SQL} ORDER BY (r.fluvius_status = 'todo') DESC, r.inspection_date NULLS LAST, r.id LIMIT 300`)).rows;
    return { reports: rows.map(view) };
  }

  /** Keuringsdocumenten in de klantdossiers (SharePoint), ook van voor de cockpit de verslagen zelf las. */
  async findInDossiers(q, user) {
    const term = String(q || '').trim().slice(0, 80);
    if (term.length < 3 || !this.documents || !this.documents.configured) return { files: [], more: 0 };
    const r = await this.documents.search(term, user, { only: /keuring|arei|eendraad|situatieschema|attest/i });
    const known = new Set((await this.pool.query('SELECT item_id, schema_item_id FROM inspection_reports')).rows.flatMap((x) => [x.item_id, x.schema_item_id]));
    return { files: r.items.filter((f) => !known.has(f.id)).map((f) => ({ id: f.id, name: f.name, path: f.path, webUrl: f.webUrl })), more: r.more };
  }

  async _row(id) {
    const r = (await this.pool.query(`${LIST_SQL} WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw fail(404, 'Verslag niet gevonden.');
    return r;
  }

  async get(id) { return view(await this._row(id)); }

  async update(id, b) {
    await this._row(id);
    const sets = []; const vals = [id];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    const text = { reportNumber: 'report_number', organism: 'organism', brand: 'brand', model: 'model', serial: 'serial' };
    for (const [k, col] of Object.entries(text)) if (b[k] !== undefined) set(col, String(b[k] || '').trim().slice(0, 120) || null);
    if (b.inspectionDate !== undefined) {
      if (b.inspectionDate && !DATE_RE.test(String(b.inspectionDate))) throw fail(400, 'Ongeldige datum.');
      // indienstname = altijd de dag van de keuring
      set('inspection_date', b.inspectionDate || null); set('commissioning_date', b.inspectionDate || null);
    }
    if (b.organismVat !== undefined) {
      const v = String(b.organismVat || '').replace(/\D/g, '');
      if (v && v.length !== 10) throw fail(400, 'Het btw-nummer van de keurder telt 10 cijfers.');
      set('organism_vat', v || null);
    }
    if (b.ean !== undefined) {
      const e = b.ean ? validEan(b.ean) : null;
      if (b.ean && !e) throw fail(400, 'Ongeldige EAN-code (18 cijfers, begint met 54).');
      set('ean', e);
    }
    if (b.powerKva !== undefined) {
      const n = b.powerKva === '' || b.powerKva == null ? null : Number(String(b.powerKva).replace(',', '.'));
      if (n != null && !(n > 0 && n < 10000)) throw fail(400, 'Ongeldig vermogen.');
      set('power_kva', n);
    }
    if (b.kind !== undefined) { if (!KINDS.includes(b.kind)) throw fail(400, 'Ongeldig type.'); set('kind', b.kind); }
    if (b.result !== undefined) { if (!['conform', 'niet-conform'].includes(b.result)) throw fail(400, 'Ongeldig resultaat.'); set('result', b.result); }
    if (sets.length) await this.pool.query(`UPDATE inspection_reports SET ${sets.join(', ')} WHERE id = $1`, vals);
    if (b.ean) await this.checkEan(id).catch((e) => console.warn('[keuringsverslag] EAN vergelijken:', e.message));
    return this.get(id);
  }

  async setFluvius(id, { status, ref }, author = null) {
    if (!FLUVIUS.includes(status)) throw fail(400, 'Ongeldige status.');
    const r = await this._row(id);
    if (status === 'done' && r.result !== 'conform') throw fail(409, 'Enkel een conform verslag kan aangemeld worden. Zet eerst het resultaat juist.');
    await this.pool.query(
      `UPDATE inspection_reports SET fluvius_status = $2, fluvius_ref = CASE WHEN $2 = 'done' THEN COALESCE($3, fluvius_ref) END, fluvius_by = $4, fluvius_at = CASE WHEN $2 = 'todo' THEN NULL ELSE now() END WHERE id = $1`,
      [id, status, status === 'done' ? String(ref || '').trim().slice(0, 100) || null : null, status === 'todo' ? null : author]);
    if (status === 'done' && r.fluvius_status !== 'done') await this._note(r.project_id, `⚡ Installatie aangemeld bij Fluvius${ref ? ` (${String(ref).trim().slice(0, 100)})` : ''}${author ? ` door ${author}` : ''}.`);
    return this.get(id);
  }

  /** Rijksregister-/ondernemingsnummer rechtstreeks uit Teamleader, enkel om over te nemen. Nergens bewaard of gelogd. */
  async customerNumber(id) {
    const r = await this._row(id);
    if (!r.customer_tl_id || !this.client || !this.inspections) throw fail(404, 'Klant is niet gekoppeld aan Teamleader.');
    const tl = await this.inspections.readCustomer(r.customer_tl_type, r.customer_tl_id);
    if (r.customer_tl_type === 'company' && tl && tl.vat) return { kind: 'kbo', value: String(tl.vat).replace(/\D/g, '') };
    if (r.customer_tl_type === 'company') throw fail(404, 'Geen btw-nummer op de bedrijfsfiche in Teamleader. Vul het daar aan.');
    if (!tl || !hasRrn(tl.rrn)) {
      // stond als gekend, maar er is geen nummer: rechtzetten zodat het opgevraagd kan worden
      if (tl) { await this.pool.query('UPDATE inspection_requests SET rrn_ok = FALSE WHERE project_id = $1 AND rrn_ok', [r.project_id]); if (this._nrCache) this._nrCache.clear(); }
      const txt = tl && tl.rrn ? String(tl.rrn).slice(0, 60) : '';
      if (txt.replace(/\D/g, '').length >= 11) throw fail(409, 'Het rijksregisternummer in Teamleader klopt niet: het controlegetal is fout, waarschijnlijk een tikfout. Verbeter het op de klantfiche of vraag het op bij de klant.');
      throw fail(404, txt ? `In Teamleader staat bij het rijksregisternummer geen volledig nummer, maar: "${txt}". Vul het daar aan of vraag het op bij de klant.` : 'Geen rijksregisternummer op de klantfiche in Teamleader. Vul het daar aan of vraag het op bij de klant.');
    }
    const digits = tl.rrn.replace(/\D/g, ''); const value = digits.length === 11 ? digits : tl.rrn; // meer dan één nummer: tonen zoals het er staat
    await this.pool.query('UPDATE inspection_requests SET rrn_ok = TRUE, rrn_issue = NULL WHERE project_id = $1', [r.project_id]);
    return { kind: 'rrn', value, valid: !!validRrn(value) };
  }

  async download(id, what, user) {
    const r = await this._row(id);
    const item = what === 'schema' ? r.schema_item_id : r.item_id;
    if (!item) throw fail(404, 'Geen apart schema bij dit verslag.');
    return this.documents.downloadUrl(item, user);
  }

  /* ---------- keuring zonder project factureren (conceptfactuur in Teamleader) ---------- */
  async _prices() {
    const r = (await this.pool.query("SELECT value FROM settings WHERE key = 'inspection_invoice'")).rows[0];
    return (r && r.value) || {};
  }

  /** Voorstel: artikels "keuring" uit Teamleader, laatst gebruikte prijs voor dit type, btw van de laatste factuur van de klant. */
  async invoicePreview(id) {
    const r = await this._row(id);
    if (!/^los-/.test(r.project_id)) throw fail(409, 'Deze keuring hoort bij een project en wordt samen met dat project gefactureerd.');
    if (!this.orders) throw fail(503, 'Facturatie is niet beschikbaar.');
    const inv = invoiceView(r);
    if (inv.state === 'done') throw fail(409, 'Er werd al een conceptfactuur gemaakt.');
    const last = (await this._prices())[r.kind] || {};
    const label = KIND_LABEL[r.kind] ? KIND_LABEL[r.kind].toLowerCase() : 'elektrische installatie';
    const [vat, products] = await Promise.all([this.orders.vatSuggestion(r.customer_tl_type, r.customer_tl_id), this.orders.products('keuring').then((l) => Promise.all(l.map(async (p, i) => (p.price == null && i < 8 && this.orders.productPrice ? { ...p, ...(await this.orders.productPrice(p.id).catch(() => ({}))) } : p)))).catch(() => [])]);
    return { customer: r.customer, order: inv.order || null, error: inv.error || null, products,
      description: last.description || `Keuring ${label}`, productId: last.productId || null, unitPrice: last.unitPrice != null ? last.unitPrice : null, vatRate: vat.rate, vatSource: vat.source };
  }

  async createInvoice(id, b, author = null) {
    const r = await this._row(id);
    if (!/^los-/.test(r.project_id)) throw fail(409, 'Deze keuring hoort bij een project en wordt samen met dat project gefactureerd.');
    if (!this.orders) throw fail(503, 'Facturatie is niet beschikbaar.');
    if (!r.customer_tl_id) throw fail(409, 'De klant is niet gekoppeld aan Teamleader.');
    const desc = String(b.description || '').trim().slice(0, 500);
    const price = Number(String(b.unitPrice == null ? '' : b.unitPrice).replace(/[€\s]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    if (!desc) throw fail(400, 'Geef een omschrijving.');
    if (String(b.unitPrice == null ? '' : b.unitPrice).trim() === '' || !(price > 0)) throw fail(400, 'Vul een prijs excl. btw in.');
    const vatRate = Number(b.vatRate);
    if (![0, 0.06, 0.12, 0.21].includes(vatRate)) throw fail(400, 'Kies een btw-tarief.');
    // één bestelling per verslag: eerst reserveren, zodat dubbel klikken nooit twee facturen geeft
    const claim = await this.pool.query("UPDATE inspection_reports SET invoice_state = 'bezig' WHERE id = $1 AND invoice_state IS DISTINCT FROM 'bezig' RETURNING loose_order_id", [id]);
    if (!claim.rows.length) throw fail(409, 'Er wordt al een conceptfactuur gemaakt.');
    try {
      const line = { kind: 'artikel', description: desc, quantity: 1, unitPrice: price, productId: b.productId || null };
      let order = null;
      if (claim.rows[0].loose_order_id) { const o = await this.orders.get(claim.rows[0].loose_order_id); if (o.status === 'gefactureerd') throw fail(409, 'Er werd al een conceptfactuur gemaakt.'); if (o.status !== 'geannuleerd') order = o; }
      if (order) order = await this.orders.update(order.id, { lines: [line], vatRate }, author);
      else {
        const title = [`Keuring ${KIND_LABEL[r.kind] ? KIND_LABEL[r.kind].toLowerCase() : ''}`.trim(), r.report_number, r.inspection_date ? longDate(r.inspection_date) : null].filter(Boolean).join(' – ');
        order = await this.orders.create({ customer: { type: r.customer_tl_type, id: r.customer_tl_id, name: r.customer }, title, lines: [line], note: 'Automatisch vanuit Verslagen & Fluvius' }, author);
        await this.pool.query('UPDATE inspection_reports SET loose_order_id = $2 WHERE id = $1', [id, order.id]);
        if (order.vat_rate !== vatRate) order = await this.orders.update(order.id, { vatRate }, author);
      }
      if (order.status === 'open') order = await this.orders.update(order.id, { action: 'ready' }, author);
      await this.orders.invoice(order.id, author, { deliveryDate: iso(r.inspection_date) });
      const prices = await this._prices();
      await this.pool.query("INSERT INTO settings (key, value) VALUES ('inspection_invoice', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [JSON.stringify({ ...prices, [r.kind]: { description: desc, unitPrice: price, productId: b.productId || null } })]);
    } finally { await this.pool.query('UPDATE inspection_reports SET invoice_state = NULL WHERE id = $1', [id]); }
    return this.get(id);
  }

  /** Niet factureren (of toch wel). */
  async setInvoice(id, state) {
    const r = await this._row(id);
    if (!['nvt', 'todo'].includes(state)) throw fail(400, 'Ongeldige keuze.');
    const inv = invoiceView(r);
    if (!inv || inv.state === 'done') throw fail(409, 'Hier valt niets te wijzigen.');
    if (inv.state === 'fout') throw fail(409, `Bestelling ${inv.order} staat al klaar bij Losse bestellingen. Annuleer ze daar als je niet wil factureren.`);
    await this.pool.query('UPDATE inspection_reports SET invoice_state = $2 WHERE id = $1', [id, state === 'nvt' ? 'nvt' : null]);
    return this.get(id);
  }

  /* ---------- klantmail 'kv' ---------- */
  async _latest(projectId) {
    return (await this.pool.query('SELECT * FROM inspection_reports WHERE project_id = $1 ORDER BY inspection_date DESC NULLS LAST, id DESC LIMIT 1', [projectId])).rows[0] || null;
  }

  async _mailable(projectId) {
    const r = await this._latest(projectId);
    if (!r) throw fail(409, 'Er is nog geen keuringsverslag bij dit project.');
    if (r.result !== 'conform') throw fail(409, 'Deze mail zegt dat de keuring goedgekeurd is, maar het verslag staat niet op "conform".');
    return r;
  }

  /** Klantmail 'kr': rijksregisternummer (en zo nodig EAN) opvragen voor de aanmelding. */
  async askExtra(projectId) {
    const m = await this.inspections.missing(projectId);
    if (!m.rrn) throw fail(409, 'Het rijksregisternummer staat intussen in Teamleader: niets op te vragen.');
    const r = await this._latest(projectId);
    return { keuringsdatum: r && r.inspection_date ? longDate(r.inspection_date) : null, keuringslink: await this.inspections.askLink(projectId) };
  }

  async mailExtra(projectId) {
    const r = await this._mailable(projectId);
    return {
      keuringsdatum: r.inspection_date ? longDate(r.inspection_date) : null, verslagnummer: r.report_number || null,
      fluviuszin: r.fluvius_status === 'done' ? 'Uw installatie is door ons ook aangemeld bij netbeheerder Fluvius; daar hoeft u niets meer voor te doen.' : '',
      attachmentNames: [r.file_name],
    };
  }

  async mailAttachments(projectId) {
    const r = await this._mailable(projectId);
    const buf = await this.documents.readFile(r.item_id, null).catch((e) => { throw fail(502, `${e.message} De mail is niet verstuurd.`); });
    if (buf.length > MAX_MAIL_BYTES) throw fail(413, `Het verslag is te groot om mee te sturen (${(buf.length / 1048576).toFixed(1)} MB, max. 2,7 MB).`);
    return [{ name: r.file_name, contentType: 'application/pdf', contentBytes: buf.toString('base64') }];
  }
}

module.exports = { InspectionReportService };
