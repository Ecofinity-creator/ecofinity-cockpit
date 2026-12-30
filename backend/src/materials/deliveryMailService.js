/**
 * Leveringsmails van leveranciers in de meegelezen mailbox (MAIL_WATCH_MAILBOX, bv. steven@ecofinity.eu).
 *
 *  - Enkel mails van een gekende leverancier (afzenderdomein: veld "maildomein", e-mail of rappeladres
 *    in Materiaal & leveranciers). Andere mails worden niet bewaard, behalve een mail van een onbekende
 *    afzender die duidelijk een levering meldt (met PDF): die komt in het lijstje met "Leverancier toevoegen?".
 *  - Uit mail + PDF-bijlage: status (verzonden/klaar/geleverd), leverdatum, track & trace, referenties.
 *  - Koppelen aan een project dat op materiaal wacht (Materiaal bestellen / in afwachting van levering):
 *    automatisch bij één zekere match, anders in "Leveringsmails toe te wijzen".
 *  - Bij koppelen: leverdatum + leverancier bij het project, status + track & trace op de kaart,
 *    PDF in het projectdossier (submap Leveringen). Fasen worden NOOIT automatisch verschoven.
 */
const P = require('./deliveryMailParse');

const ACTIVE = ['02', '03'];
const MAX_PDF = 4 * 1024 * 1024;
const MAX_TEXT = 20000;
const DEFAULT_DOMAINS = [[/mitsubishi/i, 'mee.com'], [/facq/i, 'facq.be'], [/cebeo/i, 'cebeo.be']];
const fail = (status, message) => Object.assign(new Error(message), { status });
const nk = (m) => `dlv:${m.internetMessageId || m.id}`;
// pg geeft DATE terug als Date op lokale middernacht: niet via toISOString (kan een dag verschuiven)
const ds = (d) => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));

async function pdfText(buffer) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  try { const r = await parser.getText(); return String(r.text || '').slice(0, MAX_TEXT); } finally { try { await parser.destroy(); } catch (e) { /* */ } }
}

const isPdf = (a) => /pdf/i.test(a.contentType || '') || /\.pdf$/i.test(a.name || '');

class DeliveryMailService {
  constructor({ pool, projectsRepo, documents = null, mailbox, graph }) {
    this.pool = pool; this.projectsRepo = projectsRepo; this.documents = documents;
    this.mailbox = String(mailbox || '').toLowerCase(); this.graph = graph; // graph(url) -> json (van de MailboxWatcher)
    this._seeded = false;
    this.extraMailboxes = []; // bv. info@ (orderbevestigingen), via de AppointmentReplyWatcher
  }

  _u(p, mb) { return `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mb || this.mailbox)}${p}`; }

  async _suppliers() {
    const rows = (await this.pool.query('SELECT id, name, email, reminder_email, mail_domains FROM suppliers')).rows;
    if (!this._seeded) {
      this._seeded = true;
      // eenmalig: gekende domeinen invullen bij leveranciers zonder maildomein
      for (const s of rows) {
        if (s.mail_domains) continue;
        const d = DEFAULT_DOMAINS.find(([re]) => re.test(s.name));
        if (!d) continue;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE suppliers SET mail_domains = $2 WHERE id = $1 AND mail_domains IS NULL', [s.id, d[1]]);
        s.mail_domains = d[1];
      }
    }
    return rows;
  }

  async _activeProjects() {
    const r = await this.pool.query(`SELECT p.project_id, p.project_title, p.current_phase_code, p.delivery_supplier_id, p.delivery_order_ref, d.customer
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id
      WHERE NOT COALESCE(p.closed, FALSE) AND p.current_phase_code = ANY($1) AND p.cockpit_phase_code IS NULL`, [ACTIVE]);
    return r.rows.map((x) => ({ projectId: x.project_id, customer: x.customer, title: x.project_title, phase: x.current_phase_code, supplierId: x.delivery_supplier_id, orderRef: x.delivery_order_ref }));
  }

  async _attachments(graphId, mb) {
    const j = await this.graph(this._u(`/messages/${encodeURIComponent(graphId)}/attachments?$select=id,name,contentType,size,isInline`, mb));
    // een pdf die de afzender als "inline" meestuurt, is toch een bijlage
    return (j.value || []).filter((a) => !a.isInline || isPdf(a));
  }

  /** Bijlagen van een bewaarde mail; is die intussen naar een andere map verplaatst (nieuw id), dan zoeken op het vaste mailnummer. */
  async _attachmentsAnywhere(row) {
    try { return await this._attachments(row.graph_id, row.mailbox); } catch (e) {
      const mid = String(row.message_key || '').replace(/^dlv:/, '');
      if (e.status !== 404 || !/^<.+>$/.test(mid)) throw e;
      const j = await this.graph(this._u(`/messages?$select=id&$filter=${encodeURIComponent(`internetMessageId eq '${mid.replace(/'/g, "''")}'`)}`, row.mailbox));
      const id = j.value && j.value[0] && j.value[0].id;
      if (!id) throw e;
      await this.pool.query('UPDATE delivery_mails SET graph_id = $2 WHERE id = $1', [row.id, id]);
      row.graph_id = id;
      return this._attachments(id, row.mailbox);
    }
  }

  async _attachmentBytes(graphId, attId, mb) {
    const a = await this.graph(this._u(`/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attId)}`, mb));
    return a && a.contentBytes ? Buffer.from(a.contentBytes, 'base64') : null;
  }

  /** Nieuwe mails uit Postvak IN (aangeroepen door de MailboxWatcher). */
  async handleInbox(messages, { fullText, mailbox = null }) {
    const mb = String(mailbox || this.mailbox || '').toLowerCase();
    const stats = { delivery: 0, linked: 0, pending: 0, unknown: 0 };
    if (!messages.length) return stats;
    const suppliers = await this._suppliers();
    let projects = null;
    for (const m of messages) {
      try {
        const key = nk(m);
        // eslint-disable-next-line no-await-in-loop
        if ((await this.pool.query('SELECT 1 FROM delivery_mails WHERE message_key = $1', [key])).rows.length) continue;
        const from = m.from && m.from.emailAddress ? m.from.emailAddress : {};
        const supplier = P.supplierFor(from.address, suppliers);
        if (!supplier) {
          // onbekende afzender: enkel als het er duidelijk uitziet als een levering met een bijlage
          if (!P.looksLikeSupplierMail(m.subject) || /@ecofinity\.eu$/i.test(from.address || '')) continue;
          // eslint-disable-next-line no-await-in-loop
          if (!(await this._attachments(m.id, mb)).length) continue;
          // eslint-disable-next-line no-await-in-loop
          await this._insert(m, { state: 'unknown_supplier', supplier: null, mb });
          stats.unknown += 1;
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const body = await fullText(m);
        let pdf = ''; const atts = [];
        { // altijd opvragen: "hasAttachments" klopt niet in de lijst met nieuwe mails (delta)
          // eslint-disable-next-line no-await-in-loop
          for (const a of await this._attachments(m.id, mb)) {
            atts.push({ id: a.id, name: a.name, contentType: a.contentType, size: a.size });
            if (isPdf(a) && a.size <= MAX_PDF && pdf.length < MAX_TEXT) {
              try {
                // eslint-disable-next-line no-await-in-loop
                const buf = await this._attachmentBytes(m.id, a.id, mb);
                // eslint-disable-next-line no-await-in-loop
                if (buf) pdf += `\n${await pdfText(buf)}`;
              } catch (e) { console.warn('[levering] PDF lezen mislukt:', e.message); }
            }
          }
        }
        if (!P.looksLikeDelivery({ subject: m.subject, text: body, pdfText: pdf })) continue; // factuur, nieuwsbrief, ...
        stats.delivery += 1;
        const input = { subject: m.subject || '', body, pdfText: pdf, receivedAt: m.receivedDateTime };
        const ex = P.extract(input);
        const refs = P.references(input);
        // eslint-disable-next-line no-await-in-loop
        if (!projects) projects = await this._activeProjects();
        const match = P.matchProjects({ refs, fullText: `${m.subject}\n${body}\n${pdf}`, supplierId: supplier.id, orderNo: ex.orderNo }, projects);
        // eslint-disable-next-line no-await-in-loop
        const id = await this._insert(m, { state: 'pending', supplier, ex, refs, atts, candidates: match.candidates, mb });
        if (match.auto) {
          // eslint-disable-next-line no-await-in-loop
          await this.link(id, { projectId: match.best.projectId, user: null, auto: true });
          stats.linked += 1;
        } else stats.pending += 1;
      } catch (e) { console.warn('[levering] mail verwerken mislukt:', e.message); }
    }
    if (stats.delivery || stats.unknown) console.log(`[levering] ${stats.delivery} leveringsmail(s): ${stats.linked} gekoppeld, ${stats.pending} toe te wijzen, ${stats.unknown} onbekende afzender(s)`);
    return stats;
  }

  async _insert(m, { state, supplier, ex = {}, refs = [], atts = [], candidates = [], mb = null }) {
    const from = m.from && m.from.emailAddress ? m.from.emailAddress : {};
    const r = await this.pool.query(`INSERT INTO delivery_mails (message_key, graph_id, web_link, received_at, from_address, from_name, subject, supplier_id,
        status, delivery_date, date_source, tracking_url, shipment_no, order_no, refs, attachments, candidates, state, mailbox, attachments_found)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,TRUE) ON CONFLICT (message_key) DO NOTHING RETURNING id`,
    [nk(m), m.id, m.webLink || null, m.receivedDateTime || null, (from.address || '').toLowerCase(), from.name || null, String(m.subject || '').slice(0, 300),
      supplier ? supplier.id : null, ex.status || null, ex.date || null, ex.dateSource || null, ex.trackingUrl || null, ex.shipmentNo || null, ex.orderNo || null,
      JSON.stringify(refs), JSON.stringify(atts), JSON.stringify(candidates), state, mb || this.mailbox || null]);
    return r.rows[0] && r.rows[0].id;
  }

  async _row(id) {
    const r = (await this.pool.query('SELECT * FROM delivery_mails WHERE id = $1', [Number(id)])).rows[0];
    if (!r) throw fail(404, 'Leveringsmail niet gevonden.');
    return r;
  }

  /** Mail aan een project koppelen: leverdatum, leverancier, status, track & trace, PDF in het dossier. */
  async link(id, { projectId, deliveryDate = undefined, user = null, auto = false } = {}) {
    const row = await this._row(id);
    if (row.state === 'unknown_supplier') throw fail(409, 'Voeg eerst de leverancier toe.');
    const p = await this.projectsRepo.getProjectRow(String(projectId || ''));
    if (!p) throw fail(404, 'Project niet gevonden.');
    const date = deliveryDate === undefined ? ds(row.delivery_date) : (deliveryDate || null);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw fail(400, 'Ongeldige datum.');
    const fields = {};
    if (date) fields.deliveryDate = date;
    if (row.supplier_id && !p.delivery_supplier_id) fields.deliverySupplierId = row.supplier_id;
    if (row.order_no && !p.delivery_order_ref) fields.deliveryRef = String(row.order_no).slice(0, 80);
    if (Object.keys(fields).length) await this.projectsRepo.setFollowup(p.project_id, fields, user || (auto ? 'leveringsmail' : null));
    // status enkel vooruit: bevestigd < klaar/verzonden < geleverd (een late orderbevestiging overschrijft "verzonden" niet)
    const RANK = { bevestigd: 1, klaar: 2, verzonden: 2, geleverd: 3 };
    const nst = row.status && RANK[row.status] ? row.status : null;
    const keep = nst && p.delivery_status && (RANK[p.delivery_status] || 0) > RANK[nst];
    await this.pool.query(`UPDATE projects SET delivery_status = COALESCE($2, delivery_status), delivery_tracking_url = COALESCE($3, delivery_tracking_url) WHERE project_id = $1`,
      [p.project_id, keep ? null : nst, row.tracking_url]);
    await this.pool.query(`UPDATE delivery_mails SET state = 'linked', project_id = $2, linked_by = $3, linked_at = now(), delivery_date = COALESCE($4::date, delivery_date) WHERE id = $1`,
      [row.id, p.project_id, auto ? 'automatisch' : (user || null), date]);
    console.log(`[levering] mail ${row.id} -> project ${p.project_id}${auto ? ' (automatisch)' : ''}${date ? `, levering ${date}` : ''}`);
    await this._saveDocs(row, p.project_id);
    return { ok: true };
  }

  /** PDF-bijlagen in het projectdossier, submap "Leveringen" (best effort). */
  async _saveDocs(row, projectId) {
    if (!this.documents || !this.documents.configured || !row.graph_id) return;
    const pdfs = (row.attachments || []).filter((a) => isPdf(a) && a.size <= MAX_PDF);
    if (!pdfs.length) return;
    try {
      const folder = await this.documents.ensureProjectFolder(projectId);
      const { driveId } = await this.documents.drive();
      const sub = await this.documents._ensureChild(driveId, folder.id, 'Leveringen');
      let url = null;
      for (const a of pdfs) {
        // eslint-disable-next-line no-await-in-loop
        const buf = await this._attachmentBytes(row.graph_id, a.id, row.mailbox);
        // eslint-disable-next-line no-await-in-loop
        if (buf) { const f = await this.documents.upload(sub.id, a.name || 'leveringsbon.pdf', buf, null); url = url || f.webUrl || f.url || null; }
      }
      await this.pool.query('UPDATE delivery_mails SET doc_url = $2, error = NULL WHERE id = $1', [row.id, url]);
    } catch (e) {
      console.warn('[levering] PDF in dossier mislukt:', e.message);
      await this.pool.query('UPDATE delivery_mails SET error = $2 WHERE id = $1', [row.id, `dossier: ${e.message}`.slice(0, 400)]);
    }
  }

  /**
   * Eenmalig herstel: mails van vóór de verbetering werden zonder hun bijlagen bewaard. In kleine porties alsnog ophalen;
   * gekoppelde mails krijgen hun pdf in het dossier. Koppeling, datum en status blijven zoals ze zijn.
   */
  async repairAttachments(max = 10) {
    if (this._repairing) return 0;
    this._repairing = true; let n = 0;
    try {
      const rows = (await this.pool.query("SELECT * FROM delivery_mails WHERE NOT attachments_found AND state IN ('linked','pending') ORDER BY id DESC LIMIT $1", [max])).rows;
      for (const row of rows) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const atts = row.graph_id ? (await this._attachmentsAnywhere(row)).map((a) => ({ id: a.id, name: a.name, contentType: a.contentType, size: a.size })) : [];
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('UPDATE delivery_mails SET attachments = $2, attachments_found = TRUE WHERE id = $1', [row.id, JSON.stringify(atts)]);
          if (!atts.length) continue;
          n += 1;
          // eslint-disable-next-line no-await-in-loop
          if (row.state === 'linked' && row.project_id && !row.doc_url) await this._saveDocs({ ...row, attachments: atts }, row.project_id);
        } catch (e) {
          // mail intussen verplaatst of verwijderd: niet blijven proberen; andere fout: volgende ronde
          if (e.status !== 404) throw e;
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('UPDATE delivery_mails SET attachments_found = TRUE WHERE id = $1', [row.id]);
        }
      }
      if (n) console.log(`[levering] bijlagen alsnog opgehaald voor ${n} mail(s)`);
      return n;
    } finally { this._repairing = false; }
  }

  async unlink(id, user) {
    const row = await this._row(id);
    if (row.state !== 'linked') throw fail(409, 'Deze mail is niet gekoppeld.');
    await this.pool.query(`UPDATE delivery_mails SET state = 'pending', project_id = NULL, linked_by = NULL, linked_at = NULL WHERE id = $1`, [row.id]);
    // status/track & trace enkel wissen als die van deze mail kwamen
    await this.pool.query(`UPDATE projects SET delivery_status = NULL, delivery_tracking_url = NULL WHERE project_id = $1 AND
      NOT EXISTS (SELECT 1 FROM delivery_mails WHERE project_id = $1 AND state = 'linked')`, [row.project_id]);
    console.log(`[levering] mail ${row.id} losgekoppeld van ${row.project_id} (${user || 'onbekend'})`);
    return { ok: true };
  }

  async ignore(id) {
    const row = await this._row(id);
    await this.pool.query(`UPDATE delivery_mails SET state = 'ignored' WHERE id = $1`, [row.id]);
    return { ok: true };
  }

  /** Onbekende afzender -> domein toevoegen aan een (bestaande of nieuwe) leverancier. */
  async addSupplier(id, { supplierId = null, name = null } = {}, user = null) {
    const row = await this._row(id);
    const dom = P.domainOf(row.from_address);
    if (!dom) throw fail(400, 'Geen afzenderdomein.');
    let sid = supplierId ? Number(supplierId) : null;
    if (!sid) {
      const nm = String(name || '').trim().slice(0, 120);
      if (!nm) throw fail(400, 'Kies een leverancier of geef een naam.');
      sid = (await this.pool.query(`INSERT INTO suppliers (name, kind, mail_domains, created_by) VALUES ($1,'leverancier',$2,$3) RETURNING id`, [nm, dom, user])).rows[0].id;
    } else {
      const s = (await this.pool.query('SELECT mail_domains FROM suppliers WHERE id = $1', [sid])).rows[0];
      if (!s) throw fail(404, 'Leverancier niet gevonden.');
      const list = new Set(String(s.mail_domains || '').split(/[\s,;]+/).filter(Boolean)); list.add(dom);
      await this.pool.query('UPDATE suppliers SET mail_domains = $2 WHERE id = $1', [sid, [...list].join(', ')]);
    }
    // de mail zelf opnieuw verwerken als leveringsmail
    await this.pool.query('DELETE FROM delivery_mails WHERE id = $1', [row.id]);
    let reprocessed = null;
    if (row.graph_id && this.graph) {
      try {
        const m = await this.graph(this._u(`/messages/${encodeURIComponent(row.graph_id)}?$select=id,subject,from,receivedDateTime,internetMessageId,bodyPreview,hasAttachments,webLink`, row.mailbox));
        reprocessed = await this.handleInbox([m], { fullText: async (msg) => {
          const j = await this.graph(this._u(`/messages/${encodeURIComponent(msg.id)}?$select=body`, row.mailbox)); return (j.body && j.body.content) || msg.bodyPreview || '';
        }, mailbox: row.mailbox });
      } catch (e) { console.warn('[levering] opnieuw verwerken mislukt:', e.message); }
    }
    return { ok: true, supplierId: sid, domain: dom, reprocessed };
  }

  async list({ all = false } = {}) {
    const r = await this.pool.query(`SELECT m.*, s.name AS supplier_name, d.customer AS project_customer, p.project_title
      FROM delivery_mails m LEFT JOIN suppliers s ON s.id = m.supplier_id
      LEFT JOIN projects p ON p.project_id = m.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
      WHERE ${all ? "m.created_at > now() - interval '60 days'" : "(m.state IN ('pending','unknown_supplier') OR (m.state = 'linked' AND m.linked_by = 'automatisch' AND m.linked_at > now() - interval '7 days'))"}
      ORDER BY m.received_at DESC NULLS LAST LIMIT 200`);
    const projects = await this._activeProjects();
    return {
      mailbox: [...new Set([this.mailbox, ...this.extraMailboxes].filter(Boolean))].join(' en ') || null,
      items: r.rows.map((x) => ({
        id: x.id, mailbox: x.mailbox, state: x.state, receivedAt: x.received_at, from: x.from_address, fromName: x.from_name, subject: x.subject, webLink: x.web_link,
        supplier: x.supplier_id ? { id: x.supplier_id, name: x.supplier_name } : null, status: x.status, deliveryDate: ds(x.delivery_date), dateSource: x.date_source,
        trackingUrl: x.tracking_url, shipmentNo: x.shipment_no, orderNo: x.order_no, refs: x.refs, attachments: (x.attachments || []).map((a) => ({ id: a.id, name: a.name, size: a.size })),
        candidates: x.candidates, project: x.project_id ? { projectId: x.project_id, customer: x.project_customer, title: x.project_title } : null,
        linkedBy: x.linked_by, linkedAt: x.linked_at, docUrl: x.doc_url, error: x.error,
      })),
      projects,
    };
  }

  /** PDF-bijlage doorgeven aan de cockpit (bekijken in het lijstje). */
  async attachment(id, attId) {
    const row = await this._row(id);
    const a = (row.attachments || []).find((x) => x.id === attId);
    if (!a || !row.graph_id) throw fail(404, 'Bijlage niet gevonden.');
    const buf = await this._attachmentBytes(row.graph_id, a.id, row.mailbox);
    if (!buf) throw fail(404, 'Bijlage niet gevonden.');
    return { name: a.name || 'bijlage.pdf', contentType: a.contentType || 'application/pdf', buffer: buf };
  }
}

module.exports = { DeliveryMailService };
