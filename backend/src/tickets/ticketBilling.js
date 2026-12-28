/**
 * Alles van één ticket samen factureren: regieprojecten (uren, ritten), betalende interventies en losse bestellingen
 * op één conceptfactuur. Hangt er een regieproject aan een ticket, dan gaat alles via hier: de afzonderlijke
 * knoppen (Kanban, werkbon, losse bestelling) maken dan geen eigen factuur meer, zodat niets dubbel vertrekt.
 */
const plan = require('../billing/billingPlan');
const { invoiceLines } = require('../interventions/interventionService');
const { isRegieDeal } = require('../regie/regieDeal');

const fail = (status, message) => Object.assign(new Error(message), { status });
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const nl = (d) => DAY.format(new Date(d)).split('-').reverse().join('/');
const FINAL = 'afwerking'; // slotschijf in cockpit_invoices
const sum = (lines) => plan.round2(lines.reduce((s, l) => s + plan.round2(l.quantity * l.amount), 0));

/** Nog te factureren regieprojecten van een ticket. */
async function pendingRegie(pool, ticketId) {
  if (!ticketId) return [];
  return (await pool.query(`SELECT p.project_id, p.deal_id, p.project_title, p.current_phase_code, p.cockpit_phase_code FROM projects p
    WHERE p.ticket_id = $1 AND NOT p.closed AND NOT EXISTS (SELECT 1 FROM cockpit_invoices c WHERE c.project_id = p.project_id AND c.installment = '${FINAL}') ORDER BY p.project_id`, [ticketId])).rows;
}

class TicketBilling {
  constructor({ pool, client, billing, interventions }) { Object.assign(this, { pool, client, billing, interventions }); this._busy = new Set(); }

  async _ticket(id) {
    const n = Number(id); if (!Number.isInteger(n) || n <= 0) throw fail(400, 'Ongeldig ticket.');
    const t = (await this.pool.query('SELECT id, number, subject, customer_type, customer_id, merged_into_id FROM tickets WHERE id = $1', [n])).rows[0];
    if (!t) throw fail(404, 'Ticket niet gevonden.'); return t;
  }

  /** Tickets van een klant om een regieproject aan te hangen (open, of het laatste jaar gesloten). */
  async forCustomer(customerId) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(customerId || ''))) throw fail(400, 'Ongeldige klant.');
    return (await this.pool.query(`SELECT id, number, subject, status, to_char(created_at, 'YYYY-MM-DD') AS created FROM tickets
      WHERE customer_id = $1 AND merged_into_id IS NULL AND (status <> 'gesloten' OR closed_at > now() - interval '1 year') ORDER BY status = 'gesloten', created_at DESC LIMIT 50`, [customerId])).rows;
  }

  /** Voor het ticketscherm: gekoppelde regieprojecten, en die van dezelfde klant die nog nergens aan hangen. */
  async projects(id) {
    const t = await this._ticket(id);
    const linked = (await this.pool.query(`SELECT p.project_id AS "projectId", p.deal_id AS "dealId", p.project_title AS title, c.invoice_id IS NOT NULL AS invoiced FROM projects p
      LEFT JOIN cockpit_invoices c ON c.project_id = p.project_id AND c.installment = '${FINAL}' WHERE p.ticket_id = $1 ORDER BY p.project_id`, [t.id])).rows;
    const free = t.customer_id ? (await this.pool.query(`SELECT p.project_id AS "projectId", p.project_title AS title FROM projects p JOIN deals d ON d.deal_id = p.deal_id
      WHERE d.customer_id = $1 AND p.deal_id LIKE 'regie-%' AND p.ticket_id IS NULL AND NOT p.closed
        AND NOT EXISTS (SELECT 1 FROM cockpit_invoices c WHERE c.project_id = p.project_id) ORDER BY p.created_in_cockpit_at DESC`, [t.customer_id])).rows : [];
    return { linked, free };
  }

  /** Regieproject aan een ticket hangen, of losmaken (ticketId null). */
  async link(projectId, ticketId, author) {
    const p = (await this.pool.query('SELECT p.project_id, p.deal_id, p.project_title, p.ticket_id, d.customer_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [String(projectId || '')])).rows[0];
    if (!p || !isRegieDeal(p.deal_id)) throw fail(404, 'Regieproject niet gevonden.');
    if ((await this.pool.query('SELECT 1 FROM cockpit_invoices WHERE project_id = $1', [p.project_id])).rows.length) throw fail(409, 'Dit project is al gefactureerd.');
    const t = ticketId == null ? null : await this._ticket(ticketId);
    if (t && (t.merged_into_id || t.customer_id !== p.customer_id)) throw fail(400, 'Dit ticket is niet van dezelfde klant.');
    if (t && p.ticket_id && p.ticket_id !== t.id) throw fail(409, 'Dit project hangt al aan een ander ticket.');
    await this.pool.query('UPDATE projects SET ticket_id = $2 WHERE project_id = $1', [p.project_id, t ? t.id : null]);
    const id = t ? t.id : p.ticket_id;
    if (id) await this.pool.query("INSERT INTO ticket_messages (ticket_id, kind, party, body, author) VALUES ($1,'system','intern',$2,$3)", [id, `Regieproject "${p.project_title}" ${t ? 'gekoppeld' : 'losgemaakt'}${author ? ` door ${author}` : ''}.`, author || null]);
    return { ok: true };
  }

  async _build(t) {
    const projects = await pendingRegie(this.pool, t.id);
    if (!projects.length) throw fail(409, 'Er is geen regieproject van dit ticket meer te factureren.');
    const taxRates = await this.billing._taxRates(); const s = await this.interventions.getSettings();
    const parts = []; const warnings = []; let deal = null; let tax = null; let last = null; const seen = new Set();
    for (const p of projects) {
      const pv = await this.billing.preview(p.project_id, '06', { ticket: true }); // eslint-disable-line no-await-in-loop
      const busy = Number(p.current_phase_code) < 6 ? 'het werk staat nog niet op "Uitvoering afgewerkt"' : null;
      const lines = (pv.lines || []).filter((l) => { if (l.amount || !l.productId) return true; if (seen.has(l.productId)) return false; seen.add(l.productId); return true; });
      if (pv._ctx) { deal = deal || pv._ctx.deal; tax = tax || taxRates.find((x) => x.id === (lines[0] || {}).taxRateId); if (pv.deliveryDate && (!last || pv.deliveryDate > last)) last = pv.deliveryDate; }
      parts.push({ kind: 'regie', id: p.project_id, label: `Regieproject ${p.project_title}`, lines, blocked: busy || pv.blocked || null, regie: pv._ctx && pv._ctx.regie });
      warnings.push(...(pv.warnings || []));
    }
    const dep = deal && deal.department && deal.department.id;
    const rate = (r) => taxRates.find((x) => Math.abs(x.rate - r) < 0.0001 && (!dep || (x.department && x.department.id === dep))) || taxRates.find((x) => Math.abs(x.rate - r) < 0.0001);
    const ivs = (await this.pool.query(`SELECT * FROM interventions WHERE ticket_id = $1 AND kind = 'interventie' AND invoice_id IS NULL AND billing IN ('betalend','te_bepalen') AND status <> 'geannuleerd' ORDER BY id`, [t.id])).rows;
    for (const iv of ivs) {
      const nr = `INT-${String(iv.id).padStart(4, '0')}`; const it = rate(s.vatRate);
      const blocked = iv.billing === 'te_bepalen' ? 'kies eerst hoe deze interventie gefactureerd wordt' : !iv.workorder ? 'staat op betalend, maar er is geen werkbon in de cockpit. Staan de uren al op het regieproject (werkbon uit Teamleader)? Kies dan de eerste knop' : iv.status !== 'afgewerkt' ? 'de interventie is nog niet afgewerkt' : iv.invoice_state === 'bezig' ? 'er wordt al een factuur gemaakt' : !it ? 'btw-tarief niet gevonden' : null;
      const date = iv.workorder ? nl(iv.workorder.at || Date.now()) : '';
      parts.push({ kind: 'interventie', id: iv.id, label: `Interventie ${nr}`, blocked, hours: iv.workorder ? Number(iv.workorder.hours) || 0 : 0, lines: blocked ? [] : invoiceLines(iv, iv.workorder, s, date).map((l) => ({ ...l, taxRateId: it.id, section: `Interventie ${date}` })) });
    }
    const loose = await this.interventions._looseOrderLines(t.id, taxRates, tax || rate(s.vatRate));
    if (loose.ids.length) parts.push({ kind: 'los', ids: loose.ids, label: `Losse bestelling ${loose.numbers.join(', ')}`, blocked: null, lines: loose.lines.map((l) => ({ ...l, section: 'Materiaal' })) });
    if (parts.some((p) => p.kind === 'interventie' && p.hours > 0)) warnings.push('Een interventie heeft uren op de werkbon én er zijn regie-uren: kijk na of dezelfde uren er niet twee keer op staan.');
    const free = parts.filter((p) => p.kind !== 'regie').flatMap((p) => p.lines).filter((l) => !l.amount).length;
    if (free) warnings.push(`${free} lijn${free === 1 ? '' : 'en'} van interventie of materiaal zonder prijs: vul die in op het concept.`);
    const bad = parts.filter((p) => p.blocked);
    return { parts, warnings: [...new Set(warnings)], deal, taxRates, deliveryDate: last, blocked: bad.length ? bad.map((p) => `${p.label}: ${p.blocked}`).join(' · ') : null };
  }

  async preview(id) {
    const b = await this._build(await this._ticket(id));
    const parts = b.parts.map((p) => ({ kind: p.kind, id: p.kind === 'interventie' ? p.id : null, label: p.label, blocked: p.blocked, total: sum(p.lines), lines: p.lines.map((l) => ({ description: l.description, quantity: l.quantity, amount: l.amount, section: l.section || null })) }));
    return { parts, warnings: b.warnings, blocked: b.blocked, total: plan.round2(parts.reduce((s, p) => s + p.total, 0)) };
  }

  /** Eén conceptfactuur in Teamleader. expected = totaal dat de gebruiker zag; wijkt het af, dan eerst opnieuw nakijken. */
  async invoice(id, { expected } = {}, author = null) {
    const t = await this._ticket(id);
    if (this._busy.has(t.id)) throw fail(409, 'Er wordt al een factuur gemaakt.');
    this._busy.add(t.id);
    const undo = [];
    try {
      const b = await this._build(t); if (b.blocked) throw fail(409, `Nog niet te factureren. ${b.blocked}`);
      const lines = b.parts.flatMap((p) => p.lines); const total = plan.round2(b.parts.reduce((s, p) => s + sum(p.lines), 0));
      if (expected == null || Math.abs(Number(expected) - total) > 0.005) throw fail(409, 'De bedragen zijn intussen gewijzigd. Kijk het overzicht opnieuw na.');
      const customer = b.deal && b.deal.lead && b.deal.lead.customer; if (!customer) throw fail(409, 'De klant staat niet in Teamleader.');
      // eerst alles reserveren: nooit twee facturen voor hetzelfde werk
      const take = async (sql, params, n, back) => { const r = await this.pool.query(sql, params); undo.push(() => back(r.rows.map((x) => x.id))); if (r.rows.length !== n) throw fail(409, 'Een deel van dit ticket werd intussen al gefactureerd. Kijk opnieuw na.'); };
      for (const p of b.parts) {
        /* eslint-disable no-await-in-loop */
        if (p.kind === 'regie') await take(`INSERT INTO cockpit_invoices (project_id, deal_id, installment, label, pct, amount_excl, author) SELECT project_id, deal_id, '${FINAL}', $2, 1, $3, $4 FROM projects WHERE project_id = $1 ON CONFLICT (project_id, installment) DO NOTHING RETURNING id`,
          [p.id, `Regiewerken, samen met ticket ${t.number}`, sum(p.lines), author], 1, (ids) => this.pool.query('DELETE FROM cockpit_invoices WHERE id = ANY($1::bigint[]) AND invoice_id IS NULL', [ids]));
        else {
          const table = p.kind === 'los' ? 'loose_orders' : 'interventions'; const ids = p.ids || [p.id];
          await take(`UPDATE ${table} SET invoice_state = 'bezig' WHERE id = ANY($1::bigint[]) AND invoice_id IS NULL AND (invoice_state IS NULL OR invoice_state = 'fout') RETURNING id`, [ids], ids.length,
            (got) => this.pool.query(`UPDATE ${table} SET invoice_state = NULL WHERE id = ANY($1::bigint[]) AND invoice_id IS NULL`, [got]));
        }
        /* eslint-enable no-await-in-loop */
      }
      const basics = await this.billing._draftBasics(b.deal, customer, b.taxRates);
      const body = plan.toDraftBody({ customer, ...basics, sectionTitle: `Ticket ${t.number}: ${t.subject}`, lines, invoiceDate: DAY.format(new Date()), deliveryDate: b.deliveryDate });
      const regie = b.parts.filter((p) => p.kind === 'regie');
      const d = await this.billing.delivery.draftWith({ customer, projectId: regie[0].id }, () => this.client.call('invoices.draft', body));
      const invoiceId = d.result.data && d.result.data.id; undo.length = 0; // vanaf hier bestaat de factuur
      const warnings = [...b.warnings, ...(d.warnings || [])];
      const mark = async (what, fn) => { try { await fn(); } catch (e) { console.error(`[ticketfactuur] ${t.number} ${what}:`, e.message); warnings.push(`${what} kon niet als gefactureerd gemarkeerd worden: ${e.message}`); } };
      for (const p of b.parts) await mark(p.label, async () => { // eslint-disable-line no-await-in-loop
        if (p.kind === 'regie') {
          await this.pool.query(`UPDATE cockpit_invoices SET invoice_id = $2 WHERE project_id = $1 AND installment = '${FINAL}'`, [p.id, invoiceId]);
          await this.billing.regie.mark(p.id, invoiceId, p.regie.keys, p.regie.total, author);
        } else if (p.kind === 'los') await this.pool.query(`UPDATE loose_orders SET status = 'gefactureerd', invoice_id = $2, invoice_state = 'met ticket', invoice_error = NULL, invoiced_at = now(), invoiced_by = $3, ready_at = COALESCE(ready_at, now()), updated_at = now() WHERE id = ANY($1::int[])`, [p.ids, invoiceId, author]);
        else await this.pool.query("UPDATE interventions SET invoice_id = $2, invoice_state = 'gemaakt', invoice_error = NULL, invoice_by = $3, invoice_at = now() WHERE id = $1", [p.id, invoiceId, author]);
      });
      await mark('Het ticket', () => this.pool.query("INSERT INTO ticket_messages (ticket_id, kind, party, body, author) VALUES ($1,'system','intern',$2,$3)", [t.id, `Conceptfactuur gemaakt in Teamleader: ${b.parts.map((p) => p.label).join(', ')}${author ? ` (${author})` : ''}.`, author]));
      console.log(`[ticketfactuur] ${t.number} -> ${invoiceId}`);
      return { created: true, invoiceId, total, warnings };
    } finally {
      for (const f of undo) await f().catch((e) => console.error('[ticketfactuur] vrijgeven mislukt:', e.message)); // eslint-disable-line no-await-in-loop
      this._busy.delete(t.id);
    }
  }
}

module.exports = { TicketBilling, pendingRegie };
