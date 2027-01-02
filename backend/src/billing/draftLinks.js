/**
 * Conceptfactuur aan een project koppelen vanuit "Controle conceptfacturen".
 *  - project in Teamleader: invoices.update met enkel project_id; daarna opnieuw ophalen en vergelijken;
 *  - cockpitproject (bestaat niet in Teamleader): koppeling in invoice_project_links.
 */
const { fingerprint } = require('./ledgerFixService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const same = (a, b) => fingerprint({ ...a, project: null, deal: null }) === fingerprint({ ...b, project: null, deal: null });

class DraftLinks {
  constructor({ client, pool, financeService, material = null }) { Object.assign(this, { client, pool, finance: financeService, material }); }

  async _draft(id) {
    let inv;
    try { inv = (await this.client.call('invoices.info', { id })).data; } catch (e) { throw e.status === 404 ? fail(404, 'Dit concept bestaat niet meer in Teamleader.') : e; }
    if (!inv) throw fail(404, 'Dit concept bestaat niet meer in Teamleader.');
    if (inv.status !== 'draft') throw fail(409, 'Deze factuur is intussen geboekt en is geen concept meer.');
    return inv;
  }

  /** Projecten om uit te kiezen: zonder zoekterm die van de klant van de factuur, anders zoeken op klant of titel. */
  async candidates(invoiceId, q = '') {
    const term = String(q || '').trim().slice(0, 80);
    let where; let param;
    if (term) {
      where = "(d.customer ILIKE $1 OR p.project_title ILIKE $1 OR d.title ILIKE $1)"; param = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    } else {
      const inv = await this._draft(invoiceId);
      const c = inv.invoicee && inv.invoicee.customer;
      if (!c || !c.id) return { projects: [] };
      where = '(d.customer_id = $1 OR d.customer_tl_id = $1)'; param = c.id;
    }
    const rows = (await this.pool.query(
      `SELECT p.project_id, COALESCE(p.project_title, d.title) AS title, d.customer, p.closed, p.current_phase_code, d.deal_closed_at::text AS ordered, f.total_excl::float8 AS total,
              (p.local_only OR p.legacy_project_id IS NOT NULL) AS linkable
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN deal_financials f ON f.deal_id = p.deal_id
        WHERE ${where} ORDER BY p.closed, d.deal_closed_at DESC LIMIT 25`, [param])).rows;
    return { projects: rows.map((r) => ({ projectId: r.project_id, title: r.title, customer: r.customer, closed: r.closed, phase: r.current_phase_code, orderedOn: r.ordered, totalExcl: r.total, linkable: r.linkable })) };
  }

  async link(invoiceId, projectId, author = null) {
    const p = (await this.pool.query('SELECT p.project_id, p.legacy_project_id, p.local_only, p.deal_id, p.closed, COALESCE(p.project_title, d.title) AS title FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [projectId])).rows[0];
    if (!p) throw fail(404, 'Project niet gevonden.');
    if (!p.local_only && !p.legacy_project_id) throw fail(409, 'Dit project is niet gekoppeld aan de projectmodule van Teamleader. Koppel het concept in Teamleader zelf.');
    const before = await this._draft(invoiceId);
    // schijf die de cockpit zelf maakte: hoort bij dat project, anders wordt ze daar opnieuw gefactureerd
    const own = (await this.pool.query('SELECT x.project_id, COALESCE(p.project_title, d.title) AS title FROM (SELECT project_id FROM cockpit_invoices WHERE invoice_id = $1 UNION SELECT project_id FROM regie_invoices WHERE invoice_id = $1) x LEFT JOIN projects p ON p.project_id = x.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id', [invoiceId])).rows;
    if (own.length && !own.some((r) => r.project_id === projectId)) throw fail(409, `Dit concept is gemaakt voor het project "${own[0].title || 'onbekend'}" en hoort daar al bij. Is dat het verkeerde project, verplaats dan de uren of maak het concept opnieuw.`);
    const old = (await this.pool.query(
      `SELECT t.project_id, p.legacy_project_id, p.local_only, p.deal_id FROM project_invoice_totals t JOIN projects p ON p.project_id = t.project_id
        WHERE t.project_id <> $2 AND COALESCE(t.invoices, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('id', $1::text))`, [invoiceId, projectId])).rows;
    let warning = null;
    if (p.local_only) {
      await this.pool.query(`INSERT INTO invoice_project_links (invoice_id, project_id, author) VALUES ($1,$2,$3)
        ON CONFLICT (invoice_id) DO UPDATE SET project_id = EXCLUDED.project_id, author = EXCLUDED.author, created_at = now()`, [invoiceId, projectId, author]);
    } else {
      try { await this.client.call('invoices.update', { id: invoiceId, project_id: p.legacy_project_id }); } catch (e) { throw fail(e.status && e.status < 500 ? 409 : 502, `Teamleader weigert de koppeling: ${e.message}`); }
      const after = await this._draft(invoiceId);
      if (!after.project || after.project.id !== p.legacy_project_id) throw fail(502, 'Teamleader heeft de koppeling niet overgenomen. Koppel het concept in Teamleader zelf.');
      if (!same(before, after)) warning = 'Gekoppeld, maar Teamleader wijzigde ook iets anders aan het concept. Kijk het even na in Teamleader.';
      await this.pool.query('DELETE FROM invoice_project_links WHERE invoice_id = $1', [invoiceId]);
    }
    if (!p.local_only) this.finance.setDraftProject(invoiceId, p.legacy_project_id);
    for (const r of [p, ...old]) {
      // eslint-disable-next-line no-await-in-loop
      await this.finance.refreshProject(r.project_id, r.local_only ? null : r.legacy_project_id, r.deal_id).catch(() => this.finance.invalidateProject(r.project_id).catch(() => {}));
    }
    return { ok: true, projectId, title: p.title, closed: p.closed, warning };
  }
}

module.exports = { DraftLinks };
