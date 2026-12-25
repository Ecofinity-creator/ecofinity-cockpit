/**
 * Bevestigingsmails van Fluvius ("Groene energie …", no-reply@fluvius.be) koppelen aan het keuringsverslag:
 * installatienummer en aanvraagnummer bij het project, de mail zelf (.eml) in het klantdossier (04 Keuring & AREI).
 * Koppelen gebeurt op EAN-code + type installatie. Geen (duidelijk) verslag gevonden: de mail wacht tot het er is.
 */
const { validEan } = require('./inspectionService');
const { htmlToText } = require('../mail/contactFormService');

const SENDER = 'no-reply@fluvius.be';
const LOOKBACK_DAYS = 45;
const NEW_PER_RUN = 25;

const kindOfType = (t) => (/laad/i.test(t || '') ? 'laad' : /batterij|opslag/i.test(t || '') ? 'bat' : /zon|panelen|pv/i.test(t || '') ? 'pv' : null);

/** Gegevens uit de tekst van de mail; null als het geen mail over een installatie is (pure functie, getest). */
function parseFluviusMail(raw) {
  const text = (/<[a-z][\s\S]*>/i.test(raw || '') ? htmlToText(raw) : String(raw || '')).replace(/[\u00a0\u200b]/g, ' ');
  const field = (label, re) => { const m = new RegExp(`${label}\\s*:?\\s*\\**\\s*(${re})`, 'i').exec(text); return m ? m[1].trim() : null; };
  const installation = field('Installatienummer', '[A-Z]\\d{6,10}\\b'); const ean = validEan(field('EAN-?\\s?code', '(?:\\d[ .]?){18}'));
  if (!installation || !ean) return null;
  const type = field('Installatietype', '[^\\n]{2,60}');
  return { installation: installation.toUpperCase(), request: field('Aanvraagnummer', '\\d{6,14}\\b'), ean, type, kind: kindOfType(type), subject: field('Betreft', '[^\\n]{2,80}'), ok: /succesvol\s+verwerkt/i.test(text) };
}

class FluviusMails {
  constructor({ pool, mailbox, graph, raw, reports }) {
    Object.assign(this, { pool, graph, raw, reports }); this.mailbox = String(mailbox || '').toLowerCase(); this._running = null;
  }

  get configured() { return !!(this.mailbox && this.graph); }
  _u(p) { return `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.mailbox)}${p}`; }

  run() { if (!this.configured) return Promise.resolve(null); if (!this._running) this._running = this._run().finally(() => { this._running = null; }); return this._running; }

  async _run() {
    await this._read();
    const linked = await this._link();
    const saved = await this._store();
    if (linked || saved) console.log(`[fluvius] ${linked} bevestiging(en) gekoppeld, ${saved} mail(s) in het dossier`);
    return { linked, saved };
  }

  /** Nieuwe mails van Fluvius lezen, in welke map ze ook staan. */
  async _read() {
    const since = new Date(Date.now() - LOOKBACK_DAYS * 864e5).toISOString();
    let url = this._u(`/messages?$select=id,internetMessageId,subject,from,receivedDateTime&$filter=${encodeURIComponent(`receivedDateTime ge ${since} and from/emailAddress/address eq '${SENDER}'`)}&$orderby=${encodeURIComponent('receivedDateTime desc')}&$top=50`);
    let fresh = 0;
    for (let i = 0; i < 6 && url; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this.graph(url); url = j['@odata.nextLink'] || null;
      for (const m of j.value || []) {
        const key = m.internetMessageId || m.id;
        // eslint-disable-next-line no-await-in-loop
        const known = (await this.pool.query('SELECT graph_id FROM fluvius_mails WHERE message_key = $1', [key])).rows[0];
        if (known) {
          // na verplaatsen krijgt een mail een ander id
          // eslint-disable-next-line no-await-in-loop
          if (known.graph_id !== m.id) await this.pool.query('UPDATE fluvius_mails SET graph_id = $2 WHERE message_key = $1', [key, m.id]);
          continue;
        }
        if (fresh >= NEW_PER_RUN) continue; // volgende ronde verder
        fresh += 1;
        // eslint-disable-next-line no-await-in-loop
        const b = await this.graph(this._u(`/messages/${encodeURIComponent(m.id)}?$select=body`));
        const p = parseFluviusMail(b.body && b.body.content);
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('INSERT INTO fluvius_mails (message_key, graph_id, subject, received_at, ean, kind, parsed) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (message_key) DO NOTHING',
          [key, m.id, String(m.subject || '').slice(0, 300), m.receivedDateTime, p ? p.ean : null, p ? p.kind : null, p ? JSON.stringify(p) : null]);
      }
    }
  }

  async _link() {
    const mails = (await this.pool.query('SELECT * FROM fluvius_mails WHERE report_id IS NULL AND ean IS NOT NULL ORDER BY received_at LIMIT 200')).rows;
    let n = 0;
    for (const m of mails) {
      // enkel verslagen van vóór de mail: een oudere installatie op hetzelfde adres krijgt geen nieuw nummer
      // eslint-disable-next-line no-await-in-loop
      const rows = (await this.pool.query(`SELECT id, project_id, kind, fluvius_status, fluvius_ref FROM inspection_reports WHERE ean = $1 AND result = 'conform' AND (inspection_date IS NULL OR inspection_date <= $2::timestamptz)
        ORDER BY inspection_date DESC NULLS LAST, id DESC`, [m.ean, m.received_at])).rows;
      const same = rows.filter((r) => m.kind && r.kind === m.kind);
      const p = m.parsed;
      // nummer al bij een verslag gekend, anders het verslag van dit type dat nog geen (ander) nummer heeft
      const hit = same.find((r) => r.fluvius_ref && r.fluvius_ref.includes(p.installation)) || (() => { const open = same.filter((r) => !/[A-Z]\d{6,10}/.test(r.fluvius_ref || '')); return open.length === 1 ? open[0] : null; })();
      if (!hit) continue;
      if (p.ok) {
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query(`UPDATE inspection_reports SET fluvius_ref = $2, fluvius_by = CASE WHEN fluvius_status = 'done' THEN fluvius_by ELSE 'bevestiging Fluvius' END,
          fluvius_at = CASE WHEN fluvius_status = 'done' THEN fluvius_at ELSE $3 END, fluvius_status = 'done' WHERE id = $1`, [hit.id, p.installation, m.received_at]);
        // eslint-disable-next-line no-await-in-loop
        await this.reports._note(hit.project_id, `⚡ Fluvius bevestigde de aanmelding (${p.type || 'installatie'}): installatienummer ${p.installation}${p.request ? `, aanvraagnummer ${p.request}` : ''}.`);
      }
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('UPDATE fluvius_mails SET report_id = $2 WHERE message_key = $1', [m.message_key, hit.id]);
      n += 1;
    }
    return n;
  }

  /** De mail zelf als .eml in het klantdossier; lukt het niet, dan volgende ronde opnieuw (hoogstens 20 keer). */
  async _store() {
    if (!this.raw || !this.reports.documents || !this.reports.documents.configured) return 0;
    const rows = (await this.pool.query(`SELECT f.*, r.project_id FROM fluvius_mails f JOIN inspection_reports r ON r.id = f.report_id WHERE f.item_id IS NULL AND f.tries < 20 ORDER BY f.received_at LIMIT 10`)).rows;
    let n = 0;
    for (const m of rows) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE fluvius_mails SET tries = tries + 1 WHERE message_key = $1', [m.message_key]);
        // eslint-disable-next-line no-await-in-loop
        const eml = await this.raw(this._u(`/messages/${encodeURIComponent(m.graph_id)}/$value`));
        // eslint-disable-next-line no-await-in-loop
        const folder = await this.reports._folder(m.project_id);
        const day = new Date(m.received_at).toISOString().slice(0, 10);
        // eslint-disable-next-line no-await-in-loop
        const item = await this.reports.documents.upload(folder.id, `Mail Fluvius ${day} ${m.parsed.installation}.eml`, eml, null);
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE fluvius_mails SET item_id = $2, web_url = $3 WHERE message_key = $1', [m.message_key, item.id, item.webUrl || null]);
        n += 1;
      } catch (e) { console.warn(`[fluvius] mail ${m.parsed.installation} niet in het dossier:`, e.message); }
    }
    return n;
  }
}

/** SQL: mails van Fluvius bij verslag r, nieuwste eerst. */
const MAILS_SQL = `(SELECT json_agg(json_build_object('at', f.received_at, 'installation', f.parsed->>'installation', 'request', f.parsed->>'request', 'ok', (f.parsed->>'ok')::boolean, 'webUrl', f.web_url) ORDER BY f.received_at DESC)
      FROM fluvius_mails f WHERE f.report_id = r.id) AS fluvius_mails`;

module.exports = { FluviusMails, parseFluviusMail, MAILS_SQL };
