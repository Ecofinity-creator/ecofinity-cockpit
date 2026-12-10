/**
 * Controle (enkel lezen): deals waarvan alle projecten afgesloten zijn, maar die in Teamleader nog
 * niet op dealfase "Afgewerkt" staan. Haalt alles met gepagineerde lijsten op (geen call per deal) en
 * loopt op de achtergrond; het resultaat blijft 10 minuten geldig.
 */
const { resolveCustomerName } = require('../quotes/quoteHelpers');

const TTL_MS = 10 * 60 * 1000;
const DONE = 'afgewerkt';

/** Pure functie (getest). projects: [{dealIds, status}], rows: cockpit-projecten [{deal_id, closed}]. */
function buildReport({ deals, phases, projects, rows, included = null }) {
  const byDeal = new Map(); // deal -> { any, open }
  const note = (id, isOpen) => { const x = byDeal.get(id) || { open: false }; x.open = x.open || isOpen; byDeal.set(id, x); };
  // de cockpit weet het best of een project klaar is (ook uit de oude module); anders de v2-status
  const cockpit = new Map(rows.map((r) => [r.deal_id, r.closed]));
  for (const p of projects) for (const id of p.dealIds) if (cockpit.get(id) !== true) note(id, p.status !== 'closed');
  for (const [id, closed] of cockpit) note(id, !closed);
  const phaseName = new Map(phases.map((p) => [p.id, p.name]));
  const items = [];
  for (const d of deals) {
    const st = byDeal.get(d.id);
    if (!st || st.open || d.status === 'lost') continue;
    const phase = (d.current_phase && phaseName.get(d.current_phase.id)) || null;
    if (String(phase || '').trim().toLowerCase() === DONE) continue;
    items.push({ dealId: d.id, title: d.title || '', customer: resolveCustomerName(d, included), status: d.status || null, phase,
      closedAt: d.closed_at ? String(d.closed_at).slice(0, 10) : null, webUrl: d.web_url || null });
  }
  items.sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
  return { checked: byDeal.size, items };
}

class OpenDealsReport {
  constructor({ client, projectsApi, pool, closer = null }) { Object.assign(this, { client, projectsApi, pool, closer }); this._running = null; this._last = null; }

  /** Meteen antwoord: {running:true} zolang de controle loopt, anders het resultaat. */
  get() {
    if (this._running) return { running: true };
    if (this._last && Date.now() - this._last.at < TTL_MS) return this._last.data;
    this._running = this._run()
      .then((data) => { this._last = { at: Date.now(), data }; })
      .catch((err) => { console.error('[deals-controle]', err.message); this._last = { at: Date.now() - TTL_MS + 30000, data: { error: err.message } }; })
      .finally(() => { this._running = null; });
    return { running: true };
  }

  /** Eén deal uit een recente controle op "Afgewerkt" zetten. Andere deals worden geweigerd. */
  async finish(dealId, author) {
    const last = this._last && Date.now() - this._last.at < TTL_MS ? this._last.data : null;
    const item = last && last.items && last.items.find((x) => x.dealId === dealId);
    if (!item) throw Object.assign(new Error('Deze deal staat niet in de laatste controle. Voer de controle opnieuw uit.'), { status: 409 });
    const r = await this.closer._moveDeal(dealId);
    if (!r.error) last.items = last.items.filter((x) => x !== item);
    console.log(`[deals-controle] ${item.customer} / ${item.title}: ${JSON.stringify(r)} door ${author || 'onbekend'}`);
    return { customer: item.customer, title: item.title, ...r };
  }

  async _run() {
    const projects = (await this.projectsApi.listAllProjectsWithDeals()) || [];
    const phases = await this.client.listAll('dealPhases');
    const slim = []; const included = [];
    for (let page = 1; page <= 60; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.client.call('deals.list', { include: 'lead.customer', page: { size: 100, number: page }, sort: [{ field: 'created_at', order: 'asc' }] });
      const data = res.data || [];
      for (const d of data) slim.push({ id: d.id, title: d.title, status: d.status, current_phase: d.current_phase, lead: d.lead, closed_at: d.closed_at, web_url: d.web_url });
      for (const [type, arr] of Object.entries(res.included || {})) for (const x of arr || []) included.push({ id: x.id, type, name: x.name, first_name: x.first_name, last_name: x.last_name });
      if (data.length < 100) break;
    }
    const rows = (await this.pool.query('SELECT deal_id, bool_and(closed) AS closed FROM projects WHERE deal_id IS NOT NULL GROUP BY deal_id')).rows;
    return { at: new Date().toISOString(), totalDeals: slim.length, ...buildReport({ deals: slim, phases, projects, rows, included }) };
  }
}

module.exports = { OpenDealsReport, buildReport };
