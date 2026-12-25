/**
 * Keuringsverslagen: pdf inlezen → bij het juiste project in het klantdossier bewaren (04 Keuring & AREI),
 * gegevens klaarzetten voor de aanmelding in Mijn Fluvius en het verslag naar de klant mailen (klantmail 'kv').
 *
 * Fluvius biedt geen koppeling (API) om installaties aan te melden: de aanmelding zelf gebeurt in het portaal
 * Mijn Fluvius (itsme/eID). De cockpit zet alle velden klaar en houdt bij wat nog moet gebeuren.
 * Het rijksregisternummer wordt hier NOOIT bewaard: het wordt enkel op vraag uit Teamleader gelezen.
 */
const { parseReport, schemaPages, pdfText, extractPages, matchProjects, searchProjects, kindOf } = require('./reportParser');
const { validEan, validRrn, longDate } = require('./inspectionService');

const MAX_MAIL_BYTES = 2.7 * 1024 * 1024; // Microsoft Graph sendMail: max. 4 MB per aanvraag, base64 maakt 1/3 groter
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KIND_LABEL = { laad: 'Laadpaal', pv: 'Zonnepanelen', bat: 'Thuisbatterij' };
const CUSTOMER_RE = /^(contact|company):([A-Za-z0-9-]{1,64})$/; // bewaren bij een klant zonder project
const KINDS = ['laad', 'pv', 'bat', 'ander'];
const FLUVIUS = ['todo', 'done', 'nvt'];
const fail = (status, message) => Object.assign(new Error(message), { status });
const iso = (d) => (d ? (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10)) : null);
const isPdf = (b) => Buffer.isBuffer(b) && b.length > 100 && b.subarray(0, 1024).includes('%PDF-');
const LIST_SQL = `SELECT r.*, COALESCE(p.project_title, q.description, 'Losse keuring') AS project_title, p.deal_id,
    COALESCE(d.customer, q.customer_name) AS customer, COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id,
    COALESCE(d.customer_tl_type, q.customer_tl_type) AS customer_tl_type,
    (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = r.project_id AND m.phase_code = 'kv' AND m.status = 'sent' AND m.sent_at >= r.created_at) AS mailed_at,
    (SELECT max(m.sent_at) FROM customer_mails m WHERE m.project_id = r.project_id AND m.phase_code = 'kr' AND m.status = 'sent') AS asked_at,
    (COALESCE(q.rrn_ok, FALSE) OR q.rrn_pending IS NOT NULL) AS rrn_known, q.rrn_issue
  FROM inspection_reports r LEFT JOIN projects p ON p.project_id = r.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
  LEFT JOIN inspection_requests q ON q.project_id = r.project_id`;

function view(r) {
  return {
    id: Number(r.id), projectId: r.project_id, customer: r.customer || 'Onbekende klant', projectTitle: r.project_title,
    customerTlId: r.customer_tl_id || null, customerTlType: r.customer_tl_type || null,
    fileName: r.file_name, webUrl: r.web_url || null, hasSchema: !!r.schema_item_id,
    reportNumber: r.report_number, inspectionDate: iso(r.inspection_date), validUntil: iso(r.valid_until), result: r.result,
    organism: r.organism, organismVat: r.organism_vat, ean: r.ean, kind: r.kind, brand: r.brand, model: r.model, serial: r.serial,
    commissioningDate: iso(r.commissioning_date), powerKva: r.power_kva == null ? null : Number(r.power_kva), plateKw: r.plate_kw == null ? null : Number(r.plate_kw),
    fluvius: r.fluvius_status, fluviusAt: r.fluvius_at || null, fluviusBy: r.fluvius_by || null, fluviusRef: r.fluvius_ref || null,
    rrnOk: !!r.rrn_known || r.customer_tl_type === 'company', rrnIssue: r.rrn_known ? null : r.rrn_issue || null, askedAt: r.asked_at || null, eanCheck: r.ean_check || null, eanTl: r.ean_tl || null,
    mailedAt: r.mailed_at || null, createdAt: r.created_at, createdBy: r.created_by || null,
  };
}

class InspectionReportService {
  constructor({ pool, documents, inspections = null, client = null, notes = null, mailbox = null, readPdf = pdfText, split = extractPages }) {
    Object.assign(this, { pool, documents, inspections, client, notes, mailbox, readPdf, split });
  }

  /* ---------- inlezen ---------- */
  async _candidates() {
    return (await this.pool.query(
      `SELECT p.project_id, p.project_title AS title, d.customer, COALESCE(p.cockpit_phase_code, p.current_phase_code) AS phase,
              COALESCE(q.chosen_day, q.proposed_day) AS day, FALSE AS standalone, p.closed
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN inspection_requests q ON q.project_id = p.project_id
       UNION ALL
       SELECT q.project_id, COALESCE(q.description, 'Losse keuring'), q.customer_name, NULL, COALESCE(q.chosen_day, q.proposed_day), TRUE, FALSE
         FROM inspection_requests q WHERE q.standalone`)).rows
      .map((c) => ({ projectId: c.project_id, title: c.title, customer: c.customer, phase: c.phase, day: iso(c.day), standalone: !!c.standalone, closed: !!c.closed }));
  }

  /** Voorstel + keuzelijst; afgesloten projecten enkel als de naam van de eigenaar erin staat. */
  _match(parsed, all) {
    const m = matchProjects(parsed, all);
    const list = m.candidates.filter((c) => !c.closed || c.nameFull);
    return { suggested: m.sure ? m.candidates[0].projectId : null,
      candidates: list.map(({ projectId, title, customer, score, closed }) => ({ projectId, title: closed ? `${title} (afgesloten)` : title, customer, likely: score > 0 })) };
  }

  /** Klant zoeken op naam: alle projecten (ook afgesloten) + klanten in Teamleader (ook zonder project). */
  async search(q) {
    const term = String(q || '').trim().slice(0, 80);
    if (term.length < 2) return { projects: [], customers: [], error: null };
    const projects = searchProjects(term, await this._candidates()).map((c) => ({ projectId: c.projectId, customer: c.customer, title: c.title, closed: c.closed }));
    let customers = []; let error = null;
    if (this.client) {
      const { results, errors } = await require('../teamleader/customerSearch').searchCustomers(this.client, term);
      customers = results.map((r) => ({ projectId: `${r.type}:${r.id}`, customer: r.name, company: r.type === 'company', address: r.address, suggested: !!r.suggested }));
      if (!results.length && errors.length >= 2) error = 'Zoeken in Teamleader lukte niet. Probeer zo dadelijk opnieuw.';
    }
    return { projects, customers, error };
  }

  /** Leest de pdf en stelt een project voor. Bewaart niets. */
  async read(buffer) {
    if (!isPdf(buffer)) throw fail(400, 'Dit is geen pdf-bestand.');
    let text;
    try { text = await this.readPdf(buffer); } catch (e) { throw fail(422, 'Deze pdf kon niet gelezen worden.'); }
    const parsed = parseReport(text);
    const m = this._match(parsed, await this._candidates());
    const dup = parsed.reportNumber ? (await this.pool.query('SELECT project_id FROM inspection_reports WHERE report_number = $1 LIMIT 1', [parsed.reportNumber])).rows[0] : null;
    return { parsed, ...m, duplicateOf: dup ? dup.project_id : null, readable: text.replace(/-- \d+ of \d+ --/g, '').trim().length > 50 };
  }

  /** Map "04 Keuring & AREI" van het project; een losse keuring krijgt een eigen map onder de klant. */
  async _folder(projectId) {
    const { driveId } = await this.documents.drive();
    const settings = await this.documents.getSettings();
    const sub = settings.subfolders.find((s) => /keuring/i.test(s)) || '04 Keuring & AREI';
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

  async _save(projectId, buffer, { author = null, user = null } = {}) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De koppeling met de documenten (SharePoint) is nog niet ingesteld.');
    if (!isPdf(buffer)) throw fail(400, 'Dit is geen pdf-bestand.');
    const known = (await this._candidates()).find((c) => c.projectId === projectId);
    if (!known) throw fail(404, 'Project niet gevonden.');
    let text;
    try { text = await this.readPdf(buffer); } catch (e) { throw fail(422, 'Deze pdf kon niet gelezen worden.'); }
    const p = parseReport(text);
    if (p.reportNumber && (await this.pool.query('SELECT 1 FROM inspection_reports WHERE report_number = $1', [p.reportNumber])).rows[0]) {
      throw fail(409, `Verslag ${p.reportNumber} zit al in de cockpit.`);
    }
    const label = [p.inspectionDate, p.reportNumber || 'zonder nummer'].filter(Boolean).join(' ');
    const folder = await this._folder(projectId);
    const item = await this.documents.upload(folder.id, `Keuringsverslag ${label}.pdf`, buffer, user);
    let schema = null; const warnings = [];
    const pages = schemaPages(text, p.reportNumber);
    if (pages.length) {
      try { schema = await this.documents.upload(folder.id, `Eendraadschema ${label}.pdf`, await this.split(buffer, pages), user); } catch (e) { warnings.push(`Schema's niet apart bewaard: ${e.message}`); }
    }
    const kind = p.kind || kindOf(known.title) || 'ander';
    const r = await this.pool.query(
      `INSERT INTO inspection_reports (project_id, file_name, item_id, web_url, schema_item_id, report_number, inspection_date, valid_until, result, organism, organism_vat,
         ean, kind, brand, model, serial, plate_kw, fluvius_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [projectId, item.name, item.id, item.webUrl, schema ? schema.id : null, p.reportNumber, p.inspectionDate, p.validUntil, p.result, p.organism, p.organismVat,
        p.ean, kind, p.brand, p.model, p.serial, p.plateKw, kind === 'ander' ? 'nvt' : 'todo', author]);
    if (p.eanInvalid) warnings.push('De EAN op het verslag klopt niet (controlecijfer). Kijk ze na bij de klant of de keurder.');
    if (p.result === 'conform' && this.inspections) await this.inspections.ensureInspected(projectId, p.inspectionDate).catch((e) => warnings.push(`Keuringsaanvraag: ${e.message}`));
    if (this.inspections) await this.inspections.checkKnown(projectId);
    await this.checkEan(r.rows[0].id).catch((e) => warnings.push(`EAN niet vergeleken met Teamleader: ${e.message}`));
    await this._note(projectId, `🔎 Keuringsverslag ${p.reportNumber || ''} (${p.result || 'resultaat niet herkend'}) bewaard in het klantdossier.`);
    return { report: await this.get(r.rows[0].id), warnings };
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
    if (scan) await this.mailbox.scan();
    const rows = await this.mailbox.pending();
    const all = rows.length ? await this._candidates() : [];
    const have = new Map((await this.pool.query('SELECT report_number, project_id FROM inspection_reports WHERE report_number IS NOT NULL')).rows.map((x) => [x.report_number, x.project_id]));
    const s = this.mailbox.lastScan;
    return { configured: true, folder: this.mailbox.folder, doneFolder: this.mailbox.doneFolder, moveError: this.mailbox.moveError, mailbox: this.mailbox.mailbox, lastScan: s ? { at: s.at, mails: s.mails, errors: s.errors } : null,
      mails: rows.map((m) => {
        const p = m.parsed || {}; const match = this._match(p, all);
        return { id: Number(m.id), subject: m.subject, from: m.from_address, receivedAt: m.received_at, webLink: m.web_link, fileName: m.attachment_name || null, recognised: m.readable,
          parsed: p, suggested: match.suggested, likely: match.candidates.filter((c) => c.likely), duplicate: !!(p.reportNumber && have.has(p.reportNumber)) };
      }) };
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
    if (!(await this.mailbox.moveIfDone(row.message_key, row.graph_id)) && this.mailbox.moveError) out.warnings.push(this.mailbox.moveError);
    return out;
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
    for (const [k, col] of Object.entries({ inspectionDate: 'inspection_date', commissioningDate: 'commissioning_date' })) {
      if (b[k] === undefined) continue;
      if (b[k] && !DATE_RE.test(String(b[k]))) throw fail(400, 'Ongeldige datum.');
      set(col, b[k] || null);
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
      `UPDATE inspection_reports SET fluvius_status = $2, fluvius_ref = $3, fluvius_by = $4, fluvius_at = CASE WHEN $2 = 'todo' THEN NULL ELSE now() END WHERE id = $1`,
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
    const value = tl && tl.rrn ? tl.rrn.replace(/\D/g, '') : '';
    if (!value) throw fail(404, 'Geen rijksregisternummer op de klantfiche in Teamleader. Vraag het op bij de klant.');
    await this.pool.query('UPDATE inspection_requests SET rrn_ok = TRUE, rrn_issue = NULL WHERE project_id = $1', [r.project_id]);
    return { kind: 'rrn', value, valid: !!validRrn(value) };
  }

  async download(id, what, user) {
    const r = await this._row(id);
    const item = what === 'schema' ? r.schema_item_id : r.item_id;
    if (!item) throw fail(404, 'Geen apart schema bij dit verslag.');
    return this.documents.downloadUrl(item, user);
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
    const { url } = await this.documents.downloadUrl(r.item_id, null);
    const res = await this.documents.graph.fetch(url);
    if (!res.ok) throw fail(502, 'Het verslag kon niet uit het dossier gehaald worden; de mail is niet verstuurd.');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_MAIL_BYTES) throw fail(413, `Het verslag is te groot om mee te sturen (${(buf.length / 1048576).toFixed(1)} MB, max. 2,7 MB).`);
    return [{ name: r.file_name, contentType: 'application/pdf', contentBytes: buf.toString('base64') }];
  }
}

module.exports = { InspectionReportService };
