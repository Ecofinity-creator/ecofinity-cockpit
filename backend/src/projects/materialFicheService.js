/**
 * Materiaalfiche: A5 die op het geleverde materiaal in het magazijn hangt, zodat duidelijk is voor
 * welke klant het is. Wordt afgedrukt wanneer een project naar "Geleverd, wachten op OK" gaat en kan
 * daarna zo vaak als nodig opnieuw. Geen prijzen of materiaallijst.
 *
 * Gegevens: klant, gemeente, projecttype, bestelprioriteit, dealreferentie, uitvoeringsdatum (indien
 * gepland), QR-code naar het project in de app. Gemeente en dealreferentie komen uit Teamleader
 * (deals.info + contacts.info/companies.info) en worden onthouden.
 */
const { phaseByCode, COCKPIT_PHASES } = require('../phases/phaseModel');

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const dstr = (d) => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));

/** Gemeente uit een Teamleader-contact/bedrijf (primair adres eerst; pure functie, getest). */
function cityOf(c) {
  if (!c) return null;
  const list = [...(c.addresses || [])];
  if (c.primary_address) list.unshift({ type: 'primary', address: c.primary_address });
  const pick = list.find((a) => a && a.type === 'primary' && a.address) || list.find((a) => a && a.address);
  const a = pick && pick.address;
  return a && a.city ? String(a.city).trim() : null;
}

/** App-link voor de QR-code; enkel naar een adres van de eigen hosting dat op /app/ eindigt. */
function appLink(appBase, projectId, allowedOrigins) {
  let u;
  try { u = new URL(String(appBase || '')); } catch (e) { throw fail(400, 'Ongeldig app-adres.'); }
  if (!allowedOrigins.includes(u.origin) || !/\/app\/$/.test(u.pathname)) throw fail(400, 'Dit adres hoort niet bij de cockpit.');
  return `${u.origin}${u.pathname}#/project/${encodeURIComponent(projectId)}`;
}

class MaterialFicheService {
  constructor({ pool, client, qrcode, allowedOrigins = [] }) {
    this.pool = pool; this.client = client; this.qrcode = qrcode; this.allowedOrigins = allowedOrigins;
    this._tl = new Map(); // deal-id -> { ref, city, at }
  }

  async _tlInfo(dealId, custType, custId) {
    const c = this._tl.get(dealId);
    if (c && Date.now() - c.at < 6 * 3600 * 1000) return c;
    let ref = null; let city = null;
    if (this.client) {
      try {
        const d = (await this.client.call('deals.info', { id: dealId })).data || {};
        ref = d.reference || null;
        const lead = (d.lead && d.lead.customer) || null;
        if (lead) { custType = lead.type; custId = lead.id; }
      } catch (e) { console.warn('[materiaalfiche] deal:', e.message); }
      if (custId && ['contact', 'company'].includes(custType)) {
        try { city = cityOf((await this.client.call(`${custType === 'company' ? 'companies' : 'contacts'}.info`, { id: custId })).data); } catch (e) { console.warn('[materiaalfiche] klant:', e.message); }
      }
    }
    const out = { ref, city, at: Date.now() };
    this._tl.set(dealId, out);
    return out;
  }

  /** Gegevens voor de fiche (en de projectpagina in de app). */
  async get(projectId, { appBase = null } = {}) {
    const id = String(projectId || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldig project.');
    const r = await this.pool.query(`SELECT p.project_id, p.project_title, p.current_phase_code, p.cockpit_phase_code, p.closed,
        d.deal_id, d.customer, d.title AS deal_title, d.priority_rank, d.customer_tl_id,
        i.install_date, i.start_time, i.end_time
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN project_installations i ON i.project_id = p.project_id
      WHERE p.project_id = $1`, [id]);
    const row = r.rows[0];
    if (!row) throw fail(404, 'Project niet gevonden.');
    const tl = await this._tlInfo(row.deal_id, null, row.customer_tl_id);
    const cp = row.cockpit_phase_code && COCKPIT_PHASES[row.cockpit_phase_code];
    const phaseCode = cp && row.current_phase_code === cp.base ? row.cockpit_phase_code : row.current_phase_code;
    const ph = cp && phaseCode === row.cockpit_phase_code ? cp : phaseByCode(phaseCode);
    const prints = await this.pool.query('SELECT count(*)::int AS n, max(printed_at) AS last FROM material_fiche_prints WHERE project_id = $1', [id]).catch(() => ({ rows: [{ n: 0, last: null }] }));
    const out = {
      projectId: row.project_id, dealId: row.deal_id,
      customer: row.customer || 'Onbekende klant', city: tl.city,
      type: row.project_title || row.deal_title || null,
      priority: row.priority_rank, dealRef: tl.ref,
      phaseCode: phaseCode || null, phase: ph ? ph.label : null, closed: !!row.closed,
      installDate: dstr(row.install_date), installStart: row.start_time ? String(row.start_time).slice(0, 5) : null,
      prints: { count: prints.rows[0].n || 0, last: prints.rows[0].last || null },
    };
    if (appBase && this.qrcode) {
      out.link = appLink(appBase, row.project_id, this.allowedOrigins);
      out.qr = await this.qrcode.toString(out.link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
    }
    return out;
  }

  async logPrint(projectId, author) {
    const id = String(projectId || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldig project.');
    await this.pool.query('INSERT INTO material_fiche_prints (project_id, printed_by) VALUES ($1, $2)', [id, author ? String(author).slice(0, 80) : null]);
    console.log(`[materiaalfiche] ${id} afgedrukt (${author || 'onbekend'})`);
    return { ok: true };
  }
}

module.exports = { MaterialFicheService, cityOf, appLink };
