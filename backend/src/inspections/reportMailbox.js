/**
 * Keuringsverslagen uit de mailmap "Nog te verwerken keuringen" (onder Postvak IN van de meegelezen mailbox).
 * Is het verslag volledig afgewerkt (dossier, Fluvius, mail naar de klant, eventuele factuur), dan gaat de mail naar "Verwerkte keuringen" (recht Mail.ReadWrite nodig, zie README).
 * Een mail die iemand zelf uit de map haalt, verdwijnt ook uit de lijst.
 */
const { parseReport, pdfText } = require('./reportParser');

const FOLDER = 'Nog te verwerken keuringen';
const DONE_FOLDER = 'Verwerkte keuringen';
const MAX_PDF = 25 * 1024 * 1024;
const fail = (status, message) => Object.assign(new Error(message), { status });
const isPdfAtt = (a) => /pdf/i.test(a.contentType || '') || /\.pdf$/i.test(a.name || '');

class ReportMailbox {
  constructor({ pool, mailbox, graph, request = null, folder = FOLDER, doneFolder = DONE_FOLDER, readPdf = pdfText }) {
    this.pool = pool; this.mailbox = String(mailbox || '').toLowerCase(); this.graph = graph; this.folder = folder; this.readPdf = readPdf;
    this.request = request; this.doneFolder = doneFolder; this._doneId = null; this.finished = null; // finished(rijen) => is alles van deze mail afgewerkt? (InspectionReportService)
    this.moveError = null;
    this.lastScan = null; this._running = null;
  }

  get configured() { return !!(this.mailbox && this.graph); }

  _u(p) { return `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}${p}`; }

  async _folderId() {
    const j = await this.graph(this._u(`/mailFolders/inbox/childFolders?$select=id,displayName&$filter=${encodeURIComponent(`displayName eq '${this.folder.replace(/'/g, "''")}'`)}`));
    const f = (j.value || [])[0];
    if (!f) throw fail(404, `De map "${this.folder}" staat niet onder Postvak IN van ${this.mailbox}.`);
    return f.id;
  }

  async _doneFolderId() {
    if (this._doneId) return this._doneId;
    const j = await this.request('GET', this._u('/mailFolders/inbox/childFolders?$top=250&$select=id,displayName'));
    const hit = (j.value || []).find((x) => String(x.displayName || '').trim().toLowerCase() === this.doneFolder.toLowerCase());
    this._doneId = hit ? hit.id : (await this.request('POST', this._u('/mailFolders/inbox/childFolders'), { displayName: this.doneFolder })).id;
    return this._doneId;
  }

  /**
   * Mail verplaatsen zodra elk verslag eruit volledig afgewerkt is; tot dan blijft ze in de map staan.
   * Mislukt het, dan blijft het verslag gewoon bewaard en probeert de volgende ronde opnieuw.
   */
  async moveIfDone(key, graphId) {
    if (!this.request) return false;
    const rows = (await this.pool.query("SELECT state, parsed->>'reportNumber' AS nr FROM inspection_report_mails WHERE message_key = $1", [key])).rows; const st = rows.map((r) => r.state);
    if (!st.includes('done') || st.some((s) => s === 'new' || s === 'unknown')) return false;
    if (this.finished && !(await this.finished(rows.filter((r) => r.state === 'done').map((r) => r.nr)))) return false;
    try {
      const res = await this.request('POST', this._u(`/messages/${encodeURIComponent(graphId)}/move`), { destinationId: await this._doneFolderId() });
      if (res && res.id) await this.pool.query('UPDATE inspection_report_mails SET graph_id = $2 WHERE message_key = $1', [key, res.id]);
      this.moveError = null;
      return true;
    } catch (e) {
      this._doneId = null;
      this.moveError = e.status === 403 ? `Verwerkte mails kunnen nog niet verplaatst worden: het recht Mail.ReadWrite op ${this.mailbox} ontbreekt (Exchange).` : `Mail verplaatsen mislukt: ${e.message}`;
      console.warn('[keuringsverslagen]', this.moveError);
      return false;
    }
  }

  /** Mails die in "Verwerkte keuringen" staan terwijl het verslag nog niet afgewerkt is, één keer terugzetten. */
  async _bringBack(folderId, present) {
    if (!this.request || !this.finished) return 0;
    const rows = (await this.pool.query("SELECT message_key, array_agg(parsed->>'reportNumber') AS nrs FROM inspection_report_mails WHERE state = 'done' AND returned_at IS NULL AND NOT (message_key = ANY($1)) GROUP BY message_key", [present])).rows;
    const open = [];
    // eslint-disable-next-line no-await-in-loop
    for (const r of rows) if (!(await this.finished(r.nrs))) open.push(r.message_key);
    if (!open.length) return 0;
    let url = this._u(`/mailFolders/${encodeURIComponent(await this._doneFolderId())}/messages?$select=id,internetMessageId&$top=50`); let n = 0;
    for (let i = 0; i < 10 && url; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this.graph(url); url = j['@odata.nextLink'] || null;
      for (const m of j.value || []) {
        const key = m.internetMessageId || m.id;
        if (!open.includes(key)) continue;
        // eslint-disable-next-line no-await-in-loop
        const res = await this.request('POST', this._u(`/messages/${encodeURIComponent(m.id)}/move`), { destinationId: folderId });
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE inspection_report_mails SET graph_id = $2, returned_at = now() WHERE message_key = $1', [key, (res && res.id) || m.id]);
        n += 1;
      }
    }
    return n;
  }

  scan() { if (!this._running) this._running = this._scan().finally(() => { this._running = null; }); return this._running; }

  async _scan() {
    if (!this.configured) return { skipped: true };
    const out = { at: new Date().toISOString(), mails: 0, added: 0, moved: 0, errors: [] };
    try {
      const folder = await this._folderId();
      const msgs = [];
      let url = this._u(`/mailFolders/${encodeURIComponent(folder)}/messages?$select=id,internetMessageId,subject,from,receivedDateTime,hasAttachments,webLink&$top=50`);
      for (let i = 0; i < 10 && url; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const j = await this.graph(url);
        msgs.push(...(j.value || [])); url = j['@odata.nextLink'] || null;
      }
      out.mails = msgs.length;
      const keys = [];
      for (const m of msgs) {
        const key = m.internetMessageId || m.id; keys.push(key);
        // eslint-disable-next-line no-await-in-loop
        try { out.added += await this._message(m, key); if (await this.moveIfDone(key, m.id)) out.moved += 1; } catch (e) { out.errors.push(`${m.subject || 'mail'}: ${e.message}`); }
      }
      // enkel als de volledige map gelezen is
      if (!url) await this.pool.query("UPDATE inspection_report_mails SET state = 'gone' WHERE state IN ('new','unknown') AND NOT (message_key = ANY($1))", [keys]);
      if (!url) out.returned = await this._bringBack(folder, keys).catch((e) => { console.warn('[keuringsverslagen] mail terugzetten:', e.message); return 0; });
    } catch (e) { out.errors.push(e.message); console.warn('[keuringsverslagen] mailmap lezen mislukt:', e.message); }
    this.lastScan = out;
    return out;
  }

  async _message(m, key) {
    const known = (await this.pool.query('SELECT id, state, readable FROM inspection_report_mails WHERE message_key = $1', [key])).rows;
    if (known.length) {
      // na verplaatsen krijgt een mail een ander id; terug in de map = terug in de lijst
      await this.pool.query("UPDATE inspection_report_mails SET graph_id = $2, web_link = $3, state = CASE WHEN state = 'gone' THEN (CASE WHEN readable THEN 'new' ELSE 'unknown' END) ELSE state END WHERE message_key = $1", [key, m.id, m.webLink || null]);
      return 0;
    }
    const atts = m.hasAttachments === false ? [] : ((await this.graph(this._u(`/messages/${encodeURIComponent(m.id)}/attachments?$select=id,name,contentType,size`))).value || []).filter(isPdfAtt);
    const rows = [];
    for (const a of atts) {
      let parsed = null; let ok = false;
      if (a.size <= MAX_PDF) {
        // eslint-disable-next-line no-await-in-loop
        const buf = await this._bytes(m.id, a.id); // leesfout = hele mail volgende ronde opnieuw
        try {
          // eslint-disable-next-line no-await-in-loop
          const text = await this.readPdf(buf);
          parsed = parseReport(text);
          ok = !!(parsed.reportNumber && /AREI|keuring|controlebezoek/i.test(text));
        } catch (e) { /* onleesbare pdf: komt als "niet herkend" in de lijst */ }
      }
      rows.push({ name: a.name, parsed, ok });
    }
    // enkel verslagen tonen; staat er geen enkel herkend verslag in, dan alle pdf's (of de mail zelf), zodat niets stil verdwijnt
    const good = rows.filter((r) => r.ok);
    const keep = good.length ? good : rows.length ? rows : [{ name: null, parsed: null, ok: false }];
    const from = (m.from && m.from.emailAddress) || {};
    for (const r of keep) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(
        `INSERT INTO inspection_report_mails (message_key, attachment_name, graph_id, web_link, subject, from_address, received_at, parsed, readable, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (message_key, attachment_name) DO NOTHING`,
        [key, r.name || '', m.id, m.webLink || null, String(m.subject || '').slice(0, 300), String(from.address || '').toLowerCase(), m.receivedDateTime || null,
          r.parsed ? JSON.stringify(r.parsed) : null, r.ok, r.ok ? 'new' : 'unknown']);
    }
    return keep.length;
  }

  async _bytes(graphId, attId) {
    const a = await this.graph(this._u(`/messages/${encodeURIComponent(graphId)}/attachments/${encodeURIComponent(attId)}`));
    if (!a || !a.contentBytes) throw fail(502, 'De bijlage kon niet gelezen worden.');
    return Buffer.from(a.contentBytes, 'base64');
  }

  async pending() {
    return (await this.pool.query("SELECT * FROM inspection_report_mails WHERE state IN ('new','unknown') ORDER BY received_at NULLS LAST, id LIMIT 300")).rows;
  }

  async row(id) {
    const r = (await this.pool.query('SELECT * FROM inspection_report_mails WHERE id = $1', [id])).rows[0];
    if (!r) throw fail(404, 'Mail niet gevonden.');
    return r;
  }

  async pdf(id) {
    const r = await this.row(id);
    if (!r.attachment_name) throw fail(409, 'Deze mail heeft geen pdf-bijlage.');
    const list = (await this.graph(this._u(`/messages/${encodeURIComponent(r.graph_id)}/attachments?$select=id,name,contentType,size`))).value || [];
    const a = list.find((x) => x.name === r.attachment_name && isPdfAtt(x));
    if (!a) throw fail(404, 'De bijlage is niet meer te vinden. Lees de map opnieuw in.');
    return this._bytes(r.graph_id, a.id);
  }

  async setState(id, state) { await this.pool.query('UPDATE inspection_report_mails SET state = $2 WHERE id = $1', [id, state]); }
}

module.exports = { ReportMailbox, FOLDER };
