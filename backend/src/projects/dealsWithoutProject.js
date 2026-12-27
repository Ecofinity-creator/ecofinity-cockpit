/**
 * Gewonnen deals waarvoor nooit een project gemaakt werd: ze staan op geen enkel bord, dus de facturatie wordt
 * makkelijk vergeten. Toont ze met wat er in Teamleader al op de deal gefactureerd is. Leest enkel uit Teamleader;
 * de facturen worden op de achtergrond opgehaald en een halve dag onthouden.
 */
const FRESH_MS = 12 * 36e5;
const r2 = (n) => Math.round(n * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });

/** open = nog (deels) te factureren, klaar = volledig, onbekend = geen dealwaarde. Pure functie, getest. */
function billingState(value, invoices) {
  const sum = (f) => r2(invoices.filter(f).reduce((s, i) => s + (i.amount || 0), 0));
  const invoiced = sum((i) => i.status !== 'draft'); const drafts = sum((i) => i.status === 'draft'); const all = invoiced + drafts;
  if (!(value > 0)) return { invoiced, drafts, open: null, state: all > 0 ? 'klaar' : 'onbekend' };
  const open = r2(Math.max(0, value - all));
  return { invoiced, drafts, open, state: open > Math.max(1, value * 0.02) ? 'open' : 'klaar' };
}

class DealsWithoutProject {
  constructor({ pool, client }) { this.pool = pool; this.client = client; this._inv = new Map(); this._running = null; this._error = null; }

  async _rows() {
    return (await this.pool.query(`SELECT d.deal_id, d.customer_id, d.customer, d.title, d.deal_closed_at::text AS ordered, d.web_url, COALESCE(f.total_excl, d.estimated_value) AS value
      FROM deals d LEFT JOIN deal_financials f ON f.deal_id = d.deal_id
      WHERE d.reopened_at IS NULL AND d.deal_id NOT LIKE 'regie-%' AND d.deal_closed_at >= date_trunc('year', now() - interval '1 year')::date
        AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id) AND NOT EXISTS (SELECT 1 FROM deal_no_project n WHERE n.deal_id = d.deal_id)
      ORDER BY d.deal_closed_at DESC LIMIT 1000`)).rows;
  }

  _refresh(rows) {
    const todo = rows.filter((r) => { const c = this._inv.get(r.deal_id); return !c || Date.now() - c.at > FRESH_MS; });
    if (this._running || !todo.length || (this._error && Date.now() - this._error.at < 60000)) return;
    this._error = null;
    this._running = (async () => {
      for (const r of todo) {
        // eslint-disable-next-line no-await-in-loop
        const data = ((await this.client.call('invoices.list', { filter: { deal_id: r.deal_id }, page: { size: 100, number: 1 } })) || {}).data || [];
        this._inv.set(r.deal_id, { at: Date.now(), list: data.map((i) => ({ status: i.status, amount: i.total && i.total.tax_exclusive ? Number(i.total.tax_exclusive.amount) : 0 })) });
      }
    })().catch((e) => { this._error = { at: Date.now(), message: e.message }; console.warn('[deals zonder project] facturen:', e.message); }).finally(() => { this._running = null; });
  }

  async list() {
    const rows = await this._rows(); this._refresh(rows);
    const items = rows.map((r) => {
      const c = this._inv.get(r.deal_id); const value = r.value == null ? null : Number(r.value);
      return { dealId: r.deal_id, customerId: r.customer_id, customer: r.customer, title: r.title, orderedOn: r.ordered, webUrl: r.web_url, value, ...(c ? billingState(value, c.list) : { state: 'laden' }) };
    });
    return { items, loading: items.filter((i) => i.state === 'laden').length, error: this._error ? this._error.message : null };
  }

  /** Geen project nodig (bv. al afgehandeld): uit het overzicht. Zelfde markering als bij een verwijderd cockpitproject. */
  async skip(dealId, author) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(dealId || ''))) throw fail(400, 'Ongeldige deal.');
    const r = await this.pool.query(`INSERT INTO deal_no_project (deal_id, author) SELECT d.deal_id, $2 FROM deals d WHERE d.deal_id = $1 AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id) ON CONFLICT (deal_id) DO NOTHING RETURNING deal_id`, [dealId, author || null]);
    if (!r.rowCount) throw fail(409, 'Deze deal heeft intussen een project, of stond al als afgehandeld.');
    return { ok: true };
  }
}

module.exports = { DealsWithoutProject, billingState };
