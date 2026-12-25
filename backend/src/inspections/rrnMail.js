/**
 * Rijksregisternummer in een antwoord van de klant herkennen → naar de klantfiche in Teamleader,
 * en het uit alle andere teksten (notities, antwoorden in de cockpit) weglaten.
 */
const { validRrn, validEan } = require('./inspectionService');

// jj.mm.dd-xxx.cc, met of zonder leestekens; geen deel van een langer getal of een telefoonnummer (+32…)
const RE = /(?<![\d+])(\d{2})[ .\-/]?(\d{2})[ .\-/]?(\d{2})[ .\-/]*(\d{3})[ .\-/]?(\d{2})(?!\d)/g;
const plausible = (mm, dd) => (Number(mm) % 20) <= 12 && Number(mm) <= 52 && Number(dd) <= 31;

/** Geldige nummers (uniek) + of er iets staat dat erop lijkt maar niet klopt. */
function findRrn(text) {
  const valid = new Set(); let invalid = false;
  for (const m of String(text || '').matchAll(RE)) {
    if (!plausible(m[2], m[3])) continue;
    const v = validRrn(m[0]);
    if (v) valid.add(v); else if (/[.\-/]/.test(m[0])) invalid = true;
  }
  return { valid: [...valid], invalid: invalid && !valid.size };
}

function redactRrn(text) {
  return String(text || '').replace(RE, (m, a, mm, dd) => (plausible(mm, dd) && validRrn(m) ? '[rijksregisternummer]' : m));
}

const EAN_RE = /(?<!\d)5[ .]?4(?:[ .]?\d){16}(?!\d)/g;
/** Geldige EAN-codes (uniek) + de tekst zonder die codes (zodat er geen rijksregisternummer in gelezen wordt). */
function takeEan(text) {
  const eans = new Set();
  const rest = String(text || '').replace(EAN_RE, (m) => { const v = validEan(m); if (v) eans.add(v); return v ? ' | ' : m; });
  return { eans: [...eans], rest };
}

/** Verwerkt antwoorden van klanten van wie het rijksregisternummer en/of de EAN nog ontbreekt. */
class RrnMailHandler {
  constructor({ pool, inspections }) { this.pool = pool; this.inspections = inspections; }

  /** Aanvragen met ontbrekende gegevens waarvoor we naar dit adres een keuringsmail stuurden. */
  async _pendingFor(address) {
    const r = await this.pool.query(
      `SELECT DISTINCT q.project_id, COALESCE(d.customer_tl_id, q.customer_tl_id) AS customer_tl_id, m.to_email,
              (NOT q.rrn_ok AND q.rrn_pending IS NULL) AS need_rrn, (NOT q.ean_ok AND q.ean_pending IS NULL) AS need_ean
         FROM inspection_requests q JOIN customer_mails m ON m.project_id = q.project_id AND m.phase_code IN ('kp','ku','kr','kh','kv') AND m.status = 'sent'
         LEFT JOIN projects p ON p.project_id = q.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
        WHERE (NOT q.rrn_ok AND q.rrn_pending IS NULL) OR (NOT q.ean_ok AND q.ean_pending IS NULL)`);
    return r.rows.filter((x) => String(x.to_email || '').split(/[;,]/).map((a) => a.trim().toLowerCase()).includes(address));
  }

  /** getText wordt enkel opgeroepen als er echt een nummer verwacht wordt van deze afzender. */
  async handle({ address, key, getText, at = null }) {
    const pending = await this._pendingFor(address);
    if (!pending.length) return null;
    const seen = `rrn:${key}`;
    if ((await this.pool.query('SELECT 1 FROM mail_followup_seen WHERE message_key = $1', [seen])).rows.length) return null;
    const { eans, rest } = takeEan(await getText());
    const needRrn = pending.some((x) => x.need_rrn); const needEan = pending.some((x) => x.need_ean);
    const { valid, invalid } = needRrn ? findRrn(rest) : { valid: [], invalid: false };
    const done = () => this.pool.query('INSERT INTO mail_followup_seen (message_key, deal_ids) VALUES ($1, $2) ON CONFLICT DO NOTHING', [seen, []]);
    const ids = [...new Set(pending.map((x) => x.project_id))];
    const customers = new Set(pending.map((x) => x.customer_tl_id || x.project_id));
    const rrn = customers.size === 1 && valid.length === 1 ? valid[0] : null;
    const ean = customers.size === 1 && needEan && eans.length === 1 ? eans[0] : null;
    if (rrn) await this.pool.query('UPDATE inspection_requests SET rrn_pending = $2, rrn_issue = NULL WHERE project_id = ANY($1) AND NOT rrn_ok', [ids, rrn]);
    if (ean) await this.pool.query('UPDATE inspection_requests SET ean_pending = $2 WHERE project_id = ANY($1) AND NOT ean_ok AND ean_pending IS NULL', [ids, ean]);
    if (rrn || ean) {
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        await this.inspections.pushToTeamleader(id).catch((e) => console.warn('[keuring] gegevens uit mail:', e.message)); // blijft klaarstaan, volgende ronde opnieuw
      }
      console.log(`[keuring] ${[rrn ? 'rijksregisternummer' : null, ean ? 'EAN' : null].filter(Boolean).join(' en ')} uit antwoord klant verwerkt (${ids.join(', ')})`);
    }
    if (!rrn && (valid.length || invalid)) {
      const why = valid.length > 1 ? 'de klant mailde meer dan één rijksregisternummer' : valid.length ? 'dit mailadres hoort bij meerdere klanten' : 'de klant mailde een rijksregisternummer dat niet klopt';
      await this.pool.query('UPDATE inspection_requests SET rrn_issue = $2 WHERE project_id = ANY($1)', [ids, `${why}: kijk de mail na in info@`]);
      await done();
      return { review: why };
    }
    if (rrn || ean) { await done(); return { saved: ids }; }
    // antwoord zonder bruikbaar nummer (bv. een vraag of een foto): de automatische herinnering begint opnieuw te tellen
    if (at) await this.pool.query('UPDATE inspection_requests SET data_reply_at = GREATEST(data_reply_at, $2::timestamptz) WHERE project_id = ANY($1)', [ids, at]);
    return null;
  }
}

module.exports = { findRrn, redactRrn, takeEan, RrnMailHandler };
