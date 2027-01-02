/**
 * Regie per week factureren: alle regieprojecten waar nog iets te factureren valt, in één lijst.
 * Per project een conceptfactuur in Teamleader; hangt het project aan een ticket, dan één factuur voor dat ticket.
 * Boeken en versturen gebeurt in Teamleader.
 */
const { buildDays, cleanState } = require('./regieService');
const { isRegieDeal } = require('./regieDeal');

const SINCE = '2026-12-01'; // afgewerkte projecten van daarvoor: destijds rechtstreeks in Teamleader gefactureerd
const fail = (status, message) => Object.assign(new Error(message), { status });
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const DAY_RE = /^20\d\d-\d\d-\d\d$/; const KEY_RE = /^(p|t):([A-Za-z0-9-]{1,80})$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** Laatste zondag voor vandaag: de vorige volledige week. */
const lastSunday = (day) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() || 7)); return d.toISOString().slice(0, 10); };

class RegieWeekService {
  constructor({ pool, regie, ticketBilling, check, excludedUsers = async () => [] }) { Object.assign(this, { pool, regie, ticketBilling, check, excludedUsers }); }

  async _q(sql, p = []) { return (await this.pool.query(sql, p)).rows; }

  _until(v, now) { const today = FMT_DAY.format(now); if (!v) return lastSunday(today); if (!DAY_RE.test(v)) throw fail(400, 'Ongeldige datum.'); return v > today ? today : v; }

  /** Welke projecten hebben nog iets te factureren t/m deze dag? Enkel uit de eigen databank. */
  async list({ until, now = new Date() } = {}) {
    const to = this._until(until, now); const out = new Map(); const later = [];
    const projects = (await this._q(`SELECT p.project_id, p.deal_id, p.closed, COALESCE(p.project_title, d.title) AS title, d.customer, d.customer_id, d.customer_tl_id, d.deal_closed_at::text AS ordered, g.data, t.id AS ticket_id, t.number AS ticket, t.subject,
        EXISTS (SELECT 1 FROM cockpit_invoices c WHERE c.project_id = p.project_id AND c.installment = 'afwerking') AS final
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN project_regie g ON g.project_id = p.project_id LEFT JOIN tickets t ON t.id = p.ticket_id
      WHERE p.deal_id LIKE 'regie-%' OR COALESCE(g.data->>'mode', 'vast') <> 'vast' ORDER BY d.customer`));
    const billed = new Map(); for (const r of await this._q('SELECT project_id, keys FROM regie_invoices')) { if (!billed.has(r.project_id)) billed.set(r.project_id, new Set()); (r.keys || []).forEach((k) => billed.get(r.project_id).add(k)); }
    const rows = this.check ? (await this.check._data({ now, excluded: await this.excludedUsers() }).catch((e) => { console.warn('[regie per week] controle:', e.message); return { rows: [] }; })).rows : [];
    for (const p of projects) {
      const state = cleanState(p.data || {}); const { entries, wos } = await this.regie._load(p); // eslint-disable-line no-await-in-loop
      const days = buildDays({ entries, workOrders: wos, state, billed: billed.get(p.project_id) || new Set() }).days.filter((d) => (!p.closed || d.date >= SINCE) && (d.rows.some((r) => r.on && !r.billed && r.hours > 0) || (d.trips > 0 && !d.tripBilled) || d.materials.some((m) => !m.billed && m.on !== false)));
      const now2 = days.filter((d) => d.date <= to); if (days.length && !now2.length) later.push(p.customer); if (!now2.length) continue;
      const viaTicket = p.ticket_id && isRegieDeal(p.deal_id); const key = viaTicket ? `t:${p.ticket_id}` : `p:${p.project_id}`; const ids = [p.customer_id, p.customer_tl_id].filter(Boolean);
      if (!out.has(key)) out.set(key, { key, customer: p.customer, customerId: p.customer_tl_id || p.customer_id || null, ticket: viaTicket ? { id: p.ticket_id, number: p.ticket, subject: p.subject } : null, projects: [], from: now2[0].date, to: now2[now2.length - 1].date, hours: 0, open: [], ids: [] });
      const x = out.get(key); x.ids.push(...ids); x.projects.push({ id: p.project_id, dealId: p.deal_id, title: p.title, final: p.final && !viaTicket }); x.hours = r2(x.hours + now2.reduce((s, d) => s + d.rows.filter((r) => r.on && !r.billed).reduce((a, r) => a + r.hours, 0), 0));
      x.from = [x.from, now2[0].date].sort()[0]; x.to = [x.to, now2[now2.length - 1].date].sort().pop();
      // werk van deze klant waarvan de werkbon of het project nog ontbreekt: eerst oplossen, anders moet er later een tweede factuur komen
      for (const r of rows) if (['verslag', 'project', 'uren', 'interventie'].includes(r.state) && r.endDate <= to && ((r.project && r.project.id === p.project_id) || (!r.project && r.customer && ids.includes(r.customer.id))) && !x.open.some((o) => o.key === r.key)) x.open.push({ key: r.key, state: r.state, date: r.date, title: r.title, who: r.who });
    }
    // facturen van deze klant zonder project (rechtstreeks in Teamleader gemaakt), sinds het eerste werk: staat dit er misschien al op?
    if (out.size) {
      const inv = await this._q(`SELECT i.id, i.number, i.status, i.invoice_date::text AS date, i.excl::float8 AS excl, i.title, i.customer_id, e.data->>'item' AS item FROM tl_invoices i LEFT JOIN ledger_edits e ON e.key = 'i:' || i.id
        WHERE i.kind = 'factuur' AND i.project_ref IS NULL AND i.deal_ref IS NULL AND i.customer_id = ANY($1) AND NOT EXISTS (SELECT 1 FROM tl_invoices c WHERE c.kind = 'creditnota' AND c.invoice_ref = i.id AND c.excl >= i.excl)
          AND NOT EXISTS (SELECT 1 FROM cockpit_invoices c WHERE c.invoice_id = i.id) AND NOT EXISTS (SELECT 1 FROM invoice_project_links c WHERE c.invoice_id = i.id) AND NOT EXISTS (SELECT 1 FROM regie_invoices c WHERE c.invoice_id = i.id)
          AND NOT EXISTS (SELECT 1 FROM loose_orders c WHERE c.invoice_id = i.id) AND NOT EXISTS (SELECT 1 FROM interventions c WHERE c.invoice_id = i.id)
        ORDER BY i.invoice_date NULLS LAST`, [[...out.values()].flatMap((x) => x.ids)]);
      for (const x of out.values()) { x.loose = inv.filter((i) => x.ids.includes(i.customer_id) && (!i.item || x.projects.some((p) => i.item === `d:${p.dealId}`)) && (i.status === 'draft' || !i.date || i.date >= x.from)).map((i) => ({ id: i.id, number: i.number, draft: i.status === 'draft', date: i.date, excl: i.excl, title: i.title || '' })); x.old = x.from < addDays(to, -35); delete x.ids; }
    }
    const missing = rows.filter((r) => r.state === 'verslag' && r.visitType === 'werk' && r.endDate <= to && r.endDate >= SINCE).length;
    return { until: to, today: FMT_DAY.format(now), lastSunday: lastSunday(FMT_DAY.format(now)), items: [...out.values()], later: [...new Set(later)], missing };
  }

  /** Factuurlijnen van één rij, zoals ze op het concept komen. */
  async detail({ key, until, now = new Date() } = {}) {
    const m = KEY_RE.exec(String(key || '')); if (!m) throw fail(400, 'Ongeldige regel.');
    if (m[1] === 't') {
      const b = await this.ticketBilling.preview(m[2]);
      return { key, lines: b.parts.flatMap((p) => p.lines), total: b.total, blocked: b.blocked, warnings: b.warnings };
    }
    const d = await this.regie.part(m[2], { until: this._until(until, now) }); if (!d) throw fail(409, 'Dit project staat op vaste prijs.');
    const blocked = d.blocked || (d.vat == null && d.mode === 'volledig' ? 'Kies het btw-tarief op de projectpagina.' : null);
    return { key, lines: d.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit: l.unit || null, amount: l.amount, section: l.section || null, date: l.date || null })), days: d.days, total: d.total, blocked, warnings: d.warnings.filter((w) => !/materiaallijn/.test(w)), vat: d.vat };
  }

  /** Eén dag van een project wel of niet op de factuur; geeft de nieuwe lijnen terug. */
  async day({ key, until, date, on } = {}, author = null, now = new Date()) {
    const m = KEY_RE.exec(String(key || '')); if (!m || m[1] !== 'p') throw fail(400, 'Ongeldige regel.');
    await this.regie.setDay(m[2], { date, on }, author); if (this.check) this.check.invalidate();
    return this.detail({ key, until, now });
  }

  /** Conceptfactuur maken. expected = totaal dat de gebruiker zag; prices = { lijnnummer: prijs } voor materiaal zonder prijs. */
  async invoice({ key, until, expected, prices = {} } = {}, author = null, now = new Date()) {
    const m = KEY_RE.exec(String(key || '')); if (!m) throw fail(400, 'Ongeldige regel.');
    if (expected == null || !Number.isFinite(Number(expected))) throw fail(400, 'Kijk eerst het overzicht na.');
    const r = m[1] === 't' ? await this.ticketBilling.invoice(m[2], { expected }, author) : await this.regie.invoice(m[2], author, { until: this._until(until, now), expected, prices });
    if (this.check) this.check.invalidate();
    return { created: true, invoiceId: r.invoiceId, total: r.total == null ? r.totalExcl : r.total, warnings: (r.warnings || []).filter((w) => !/materiaallijn/.test(w)) };
  }
}

module.exports = { RegieWeekService, lastSunday };
