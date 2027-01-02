/**
 * Losse bestellingen: kleine klantbestellingen zonder deal of offerte in Teamleader (een paar
 * artikels, eventueel wat regiewerk). Doel: niet vergeten te factureren.
 *
 *  open -> klaar (om te factureren) -> gefactureerd (conceptfactuur in Teamleader; de boekhouding kijkt na)
 *  open/klaar -> geannuleerd
 *
 *  - btw: voorstel uit de laatste factuur van de klant in Teamleader (meest gebruikte tarief), anders
 *    het standaardtarief uit de instellingen; per bestelling aan te passen.
 *  - regiewerk: uren x uurtarief (instelbaar, standaard € 65 excl. btw); voorstel uit de
 *    urenregistratie van Teamleader voor die klant.
 *  - enkel kantoor (supervisor/beheerder).
 */
const plan = require('../billing/billingPlan');
const { regiePrice, getRegiePct, labourIn } = require('../products/regiePrice');
const { getTariffs } = require('../regie/tariffs');

const SETTINGS_KEY = 'loose_orders';
const DEFAULTS = { hourlyRate: 65, staleDays: 7, defaultVat: 0.21 };
const STATUSES = ['open', 'klaar', 'gefactureerd', 'geannuleerd'];
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const fail = (status, message) => Object.assign(new Error(message), { status });
const txt = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v, min, max, def) => { if (v == null || v === '') return def; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const VAT_OK = (v) => [0, 0.06, 0.12, 0.21].includes(Number(v));

/** Bedrag ("1.234,56" / "12,5" / 12.5 / leeg) -> getal of null. */
function priceOf(v) {
  if (v == null || v === '') return null;
  let s = String(v).replace(/[€\s\u00a0]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n) || Math.abs(n) > 1000000) throw fail(400, `Ongeldige prijs: ${v}`);
  return r2(n);
}

/** Lijnen uit het scherm -> nette lijst (pure functie, getest). */
function cleanLines(lines, hourlyRate) {
  if (!Array.isArray(lines)) return [];
  return lines.slice(0, 60).map((l, i) => {
    const kind = l && l.kind === 'regie' ? 'regie' : 'artikel';
    const description = txt(l && l.description, 500) || (kind === 'regie' ? 'Regiewerk' : null);
    if (!description) return null;
    const quantity = r2(num(l.quantity, -100000, 100000, 1));
    let unitPrice = priceOf(l.unitPrice);
    if (kind === 'regie' && unitPrice == null) unitPrice = r2(hourlyRate);
    const productId = l.productId && /^[0-9a-f-]{8,64}$/i.test(String(l.productId)) ? String(l.productId) : null;
    return { position: i, kind, productId, description, quantity, unitPrice };
  }).filter(Boolean);
}

/** Totaal excl. btw (pure functie, getest). */
function totalOf(lines) {
  return r2((lines || []).reduce((s, l) => s + Number(l.quantity || 0) * Number(l.unitPrice != null ? l.unitPrice : (l.unit_price || 0)), 0));
}

/** Meest gebruikte btw-tarief op een factuur (pure functie, getest). */
function vatFromInvoice(invoice, ratesById) {
  const count = new Map();
  for (const g of (invoice && invoice.grouped_lines) || []) {
    for (const l of g.line_items || []) {
      const id = l.tax && l.tax.id;
      if (!id || !ratesById.has(id)) continue;
      const rate = ratesById.get(id);
      count.set(rate, (count.get(rate) || 0) + 1);
    }
  }
  if (!count.size) return null;
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

class LooseOrderService {
  constructor({ pool, client, billing }) { this.pool = pool; this.client = client; this.billing = billing; }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      hourlyRate: num(v.hourlyRate, 0, 1000, DEFAULTS.hourlyRate),
      staleDays: Math.round(num(v.staleDays, 1, 90, DEFAULTS.staleDays)),
      defaultVat: VAT_OK(v.defaultVat) ? Number(v.defaultVat) : DEFAULTS.defaultVat,
      regiePct: await getRegiePct(this.pool).catch(() => 10), // in te stellen bij de productgroepen
    };
  }

  async saveSettings(b = {}) {
    const cur = await this.getSettings();
    const next = {
      hourlyRate: b.hourlyRate !== undefined ? r2(num(b.hourlyRate, 0, 1000, cur.hourlyRate)) : cur.hourlyRate,
      staleDays: b.staleDays !== undefined ? Math.round(num(b.staleDays, 1, 90, cur.staleDays)) : cur.staleDays,
      defaultVat: b.defaultVat !== undefined && VAT_OK(b.defaultVat) ? Number(b.defaultVat) : cur.defaultVat,
    };
    await this.pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SETTINGS_KEY, JSON.stringify(next)]);
    return { ...next, regiePct: cur.regiePct };
  }

  async _nextNumber() {
    const year = FMT_DAY.format(new Date()).slice(0, 4);
    const r = await this.pool.query(`SELECT max(substring(number from 9)::int) AS n FROM loose_orders WHERE number LIKE $1`, [`LB-${year}-%`]);
    return `LB-${year}-${String((r.rows[0].n || 0) + 1).padStart(3, '0')}`;
  }

  /** Btw-voorstel: tarief van de laatste factuur van de klant in Teamleader. */
  async vatSuggestion(customerType, customerId) {
    const s = await this.getSettings();
    if (!this.client || !['contact', 'company'].includes(customerType) || !customerId) return { rate: s.defaultVat, source: 'standaard (geen klant uit Teamleader)' };
    try {
      const res = await this.client.call('invoices.list', {
        filter: { customer: { type: customerType, id: customerId } },
        sort: [{ field: 'invoice_date', order: 'desc' }], page: { size: 5, number: 1 },
      });
      const rates = this.billing ? await this.billing._taxRates() : [];
      const byId = new Map(rates.map((t) => [t.id, Number(t.rate)]));
      for (const inv of res.data || []) {
        // eslint-disable-next-line no-await-in-loop
        const full = (await this.client.call('invoices.info', { id: inv.id })).data;
        const rate = vatFromInvoice(full, byId);
        if (rate != null) {
          const nr = full.invoice_number || (full.status === 'draft' ? 'concept' : '');
          return { rate, source: `laatste factuur ${nr}${full.invoice_date ? ` (${full.invoice_date})` : ''}`.trim(), departmentId: full.department && full.department.id };
        }
      }
      return { rate: s.defaultVat, source: 'standaard (nog geen factuur bij deze klant)' };
    } catch (e) {
      return { rate: s.defaultVat, source: `standaard (facturen niet op te halen: ${e.message})` };
    }
  }

  async list({ all = false } = {}) {
    const rows = (await this.pool.query(`
      SELECT o.*, (SELECT t.number FROM tickets t WHERE t.id = o.ticket_id) AS ticket_number,
             COALESCE((SELECT sum(l.quantity * COALESCE(l.unit_price, 0)) FROM loose_order_lines l WHERE l.order_id = o.id), 0) AS total,
             (SELECT count(*)::int FROM loose_order_lines l WHERE l.order_id = o.id AND l.unit_price IS NULL) AS no_price,
             (SELECT count(*)::int FROM loose_order_lines l WHERE l.order_id = o.id) AS line_count
        FROM loose_orders o ${all ? '' : `WHERE o.status IN ('open','klaar') OR (o.status = 'gefactureerd' AND o.invoiced_at > now() - interval '14 days')`}
       ORDER BY CASE o.status WHEN 'klaar' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, o.created_at DESC LIMIT 500`)).rows;
    const s = await this.getSettings();
    return { settings: s, orders: rows.map((o) => ({ ...o, total: r2(o.total), stale: o.status === 'klaar' && o.ready_at && Date.now() - new Date(o.ready_at).getTime() > s.staleDays * 864e5 })) };
  }

  async counts() {
    const s = await this.getSettings();
    const r = (await this.pool.query(`SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status = 'klaar')::int AS klaar,
        count(*) FILTER (WHERE status = 'klaar' AND ready_at < now() - ($1 || ' days')::interval)::int AS stale,
        COALESCE(sum((SELECT sum(l.quantity * COALESCE(l.unit_price, 0)) FROM loose_order_lines l WHERE l.order_id = o.id)) FILTER (WHERE status IN ('open','klaar')), 0) AS total
      FROM loose_orders o`, [String(s.staleDays)])).rows[0];
    return { open: r.open, klaar: r.klaar, stale: r.stale, total: r2(r.total) };
  }

  async get(id) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) throw fail(400, 'Ongeldig ID.');
    const o = (await this.pool.query('SELECT * FROM loose_orders WHERE id = $1', [n])).rows[0];
    if (!o) throw fail(404, 'Bestelling niet gevonden.');
    const lines = (await this.pool.query('SELECT * FROM loose_order_lines WHERE order_id = $1 ORDER BY position, id', [n])).rows
      .map((l) => ({ id: l.id, kind: l.kind, productId: l.product_id, description: l.description, quantity: Number(l.quantity), unitPrice: l.unit_price == null ? null : Number(l.unit_price) }));
    let ticket = null; let withIntervention = null; let withRegie = false;
    if (o.ticket_id) {
      ticket = (await this.pool.query('SELECT id, number, subject FROM tickets WHERE id = $1', [o.ticket_id]).catch(() => ({ rows: [] }))).rows[0] || null;
      withIntervention = await this.pendingIntervention(o.ticket_id);
      withRegie = (await require('../tickets/ticketBilling').pendingRegie(this.pool, o.ticket_id)).length > 0;
    }
    return { ...o, vat_rate: o.vat_rate == null ? null : Number(o.vat_rate), lines, total: totalOf(lines), ticket, withIntervention, withRegie };
  }

  /** Interventie van hetzelfde ticket die nog gefactureerd moet worden (betalend of nog te bepalen). */
  async pendingIntervention(ticketId) {
    const r = await this.pool.query(`SELECT id, billing, status FROM interventions WHERE ticket_id = $1 AND kind = 'interventie' AND invoice_id IS NULL
        AND billing IN ('betalend','te_bepalen') AND status NOT IN ('geannuleerd') ORDER BY id DESC LIMIT 1`, [ticketId]).catch(() => ({ rows: [] }));
    const i = r.rows[0];
    return i ? { id: i.id, number: `INT-${String(i.id).padStart(4, '0')}`, billing: i.billing, status: i.status } : null;
  }

  async create(b = {}, author) {
    let ticket = null;
    if (b.ticketId != null && b.ticketId !== '') {
      const tid = Number(b.ticketId);
      if (!Number.isInteger(tid) || tid <= 0) throw fail(400, 'Ongeldig ticket.');
      ticket = (await this.pool.query('SELECT id, number, subject, customer_type, customer_id, customer_name FROM tickets WHERE id = $1', [tid])).rows[0];
      if (!ticket) throw fail(404, 'Ticket niet gevonden.');
      if (!b.customer || !b.customer.name) b = { ...b, customer: { type: ticket.customer_type, id: ticket.customer_id, name: ticket.customer_name } };
      if (!b.title) b = { ...b, title: ticket.subject };
    }
    const c = b.customer || {};
    const type = ['contact', 'company'].includes(c.type) ? c.type : null;
    const custId = type && /^[0-9a-f-]{8,64}$/i.test(String(c.id || '')) ? String(c.id) : null;
    const name = txt(c.name, 200);
    if (!name) throw fail(400, 'Kies een klant.');
    const title = txt(b.title, 200);
    if (!title) throw fail(400, 'Geef een korte omschrijving (bv. "Extra stopcontact garage").');
    const s = await this.getSettings();
    const vat = custId ? await this.vatSuggestion(type, custId) : { rate: s.defaultVat, source: 'standaard (klant niet in Teamleader)' };
    const lines = cleanLines(b.lines, s.hourlyRate);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const number = await this._nextNumber();
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await this.pool.query(`INSERT INTO loose_orders (number, customer_type, customer_id, customer_name, title, note, vat_rate, vat_source, created_by, updated_by, ticket_id, regie_prices)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11) RETURNING id`, [number, custId ? type : null, custId, name, title, txt(b.note, 2000), vat.rate, vat.source, author || null, ticket ? ticket.id : null, b.regiePrices === true]);
        const id = r.rows[0].id;
        if (ticket) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(`INSERT INTO ticket_messages (ticket_id, kind, party, body, author) VALUES ($1,'system','intern',$2,$3)`,
            [ticket.id, `Losse bestelling ${number} aangemaakt${author ? ` door ${author}` : ''} (materiaal; wordt samen met de interventie gefactureerd).`, author || null]).catch(() => {});
        }
        // eslint-disable-next-line no-await-in-loop
        await this._saveLines(id, lines);
        return this.get(id);
      } catch (e) { if (e.code !== '23505' || attempt === 2) throw e; } // nummer dubbel (gelijktijdig): opnieuw
    }
    return null;
  }

  async _saveLines(id, lines) {
    await this.pool.query('DELETE FROM loose_order_lines WHERE order_id = $1', [id]);
    for (const l of lines) {
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO loose_order_lines (order_id, position, kind, product_id, description, quantity, unit_price) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, l.position, l.kind, l.productId, l.description, l.quantity, l.unitPrice]);
    }
  }

  async update(id, b = {}, author) {
    const o = await this.get(id);
    if (['gefactureerd', 'geannuleerd'].includes(o.status) && b.action !== 'reopen') throw fail(409, `Deze bestelling is ${o.status}: niets meer te wijzigen.`);
    if (b.action) return this._action(o, b, author);
    const sets = ['updated_at = now()', 'updated_by = $2']; const vals = [o.id, author || null];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if ('title' in b) { const t = txt(b.title, 200); if (!t) throw fail(400, 'De omschrijving mag niet leeg zijn.'); set('title', t); }
    if ('note' in b) set('note', txt(b.note, 2000));
    if (typeof b.regiePrices === 'boolean') set('regie_prices', b.regiePrices);
    if ('vatRate' in b) {
      if (!VAT_OK(b.vatRate)) throw fail(400, 'Ongeldig btw-tarief.');
      if (Number(b.vatRate) !== o.vat_rate) { set('vat_rate', Number(b.vatRate)); set('vat_source', 'manueel gekozen'); }
    }
    await this.pool.query(`UPDATE loose_orders SET ${sets.join(', ')} WHERE id = $1`, vals);
    if ('lines' in b) await this._saveLines(o.id, cleanLines(b.lines, (await this.getSettings()).hourlyRate));
    return this.get(o.id);
  }

  async _action(o, b, author) {
    if (b.action === 'ready') {
      if (o.status !== 'open') throw fail(409, 'Enkel een open bestelling kan klaar gezet worden.');
      if (!o.lines.length) throw fail(400, 'Voeg eerst minstens één lijn toe.');
      await this.pool.query(`UPDATE loose_orders SET status = 'klaar', ready_at = now(), ready_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, author || null]);
    } else if (b.action === 'open') {
      if (o.status !== 'klaar') throw fail(409, 'Enkel een bestelling die klaar staat kan terug open.');
      await this.pool.query(`UPDATE loose_orders SET status = 'open', ready_at = NULL, ready_by = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, author || null]);
    } else if (b.action === 'cancel') {
      if (!['open', 'klaar'].includes(o.status)) throw fail(409, 'Deze bestelling kan niet meer geannuleerd worden.');
      await this.pool.query(`UPDATE loose_orders SET status = 'geannuleerd', cancelled_reason = $3, updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, author || null, txt(b.reason, 300)]);
    } else if (b.action === 'reopen') {
      if (o.status !== 'geannuleerd') throw fail(409, 'Enkel een geannuleerde bestelling kan terug open.');
      await this.pool.query(`UPDATE loose_orders SET status = 'open', cancelled_reason = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, author || null]);
    } else throw fail(400, 'Onbekende actie.');
    return this.get(o.id);
  }

  /** Geregistreerde uren (Teamleader) bij deze klant, vanaf een week voor de bestelling — voorstel voor het regiewerk. */
  async hours(id) {
    const o = await this.get(id);
    if (!o.customer_id) return { entries: [], total: 0 };
    const r = await this.pool.query(`SELECT id, started_on::text AS day, duration_seconds, description, project_id, manual_project_id
        FROM time_entries WHERE customer_id = $1 AND started_on >= ($2::date - 7) ORDER BY started_on DESC LIMIT 60`, [o.customer_id, FMT_DAY.format(new Date(o.created_at))]).catch(() => ({ rows: [] }));
    const entries = r.rows.map((e) => ({ day: e.day, hours: r2(e.duration_seconds / 3600), description: e.description || null, onProject: !!(e.project_id || e.manual_project_id) }));
    return { entries, total: r2(entries.filter((e) => !e.onProject).reduce((s, e) => s + e.hours, 0)) };
  }

  /** Projectprijs (Teamleader) en regieprijs van één artikel: products.list geeft geen verkoopprijs mee, products.info wel. */
  async productPrice(id) {
    if (!/^[0-9a-f-]{8,64}$/i.test(String(id || '')) || !this.client) return { price: null, regie: null };
    const p = ((await this.client.call('products.info', { id })) || {}).data || {};
    const price = p.selling_price && p.selling_price.amount != null ? Number(p.selling_price.amount) : null; const pct = await getRegiePct(this.pool);
    const labour = await labourIn(this.pool, id, async () => { const v = ((await this.pool.query("SELECT value FROM settings WHERE key = 'samenstellingen'")).rows[0] || {}).value || {}; return v.hourlyRate != null ? Number(v.hourlyRate) : (await getTariffs(this.pool)).rate; });
    return { price, regie: regiePrice(price, pct, labour), pct, labour };
  }

  /** Artikels zoeken in de Teamleader-productendatabank (naam en code). */

  async products(q) {
    const term = txt(q, 80);
    if (!term || term.length < 2 || !this.client) return [];
    const res = await this.client.call('products.list', { filter: { term }, page: { size: 15, number: 1 } });
    return (res.data || []).map((p) => ({
      id: p.id, name: p.name, code: p.code || null,
      price: p.selling_price && p.selling_price.amount != null ? Number(p.selling_price.amount) : null,
    }));
  }

  /** Gegevens voor het magazijnetiket: gemeente van de klant uit Teamleader. */
  async fiche(id) {
    const o = await this.get(id);
    let city = null;
    if (this.client && o.customer_id) {
      try {
        const { cityOf } = require('../projects/materialFicheService');
        city = cityOf((await this.client.call(o.customer_type === 'company' ? 'companies.info' : 'contacts.info', { id: o.customer_id })).data);
      } catch (e) { /* zonder gemeente */ }
    }
    return { number: o.number, city };
  }

  /** Conceptfactuur in Teamleader (één keer per bestelling). */
  async invoice(id, author, { separate = false, deliveryDate = null } = {}) {
    const o = await this.get(id);
    if (o.status !== 'klaar') throw fail(409, 'Zet de bestelling eerst op "klaar om te factureren".');
    if (o.withIntervention && !separate) throw fail(409, `Deze bestelling wordt samen met interventie ${o.withIntervention.number} van het ticket gefactureerd. Kies "toch apart factureren" als dat niet de bedoeling is.`);
    if (o.withRegie && !separate) throw fail(409, 'Deze bestelling wordt samen met het regieproject van het ticket gefactureerd. Maak de factuur in het ticket.');
    if (!o.customer_id) throw fail(400, 'De klant staat niet in Teamleader: maak de factuur manueel en zet de bestelling daarna op gefactureerd.');
    if (!o.lines.length) throw fail(400, 'Er zijn geen lijnen om te factureren.');
    if (o.lines.some((l) => l.unitPrice == null)) throw fail(400, 'Vul eerst bij elke lijn een prijs in.');
    if (!this.client || !this.billing) throw fail(503, 'Facturatie is niet beschikbaar.');
    const res = await this.pool.query(`UPDATE loose_orders SET invoice_state = 'bezig' WHERE id = $1 AND invoice_id IS NULL AND (invoice_state IS NULL OR invoice_state = 'fout') RETURNING id`, [o.id]);
    if (!res.rows.length) throw fail(409, o.invoice_id ? 'Er werd al een conceptfactuur gemaakt.' : 'Er wordt al een conceptfactuur gemaakt.');
    try {
      const rates = await this.billing._taxRates();
      const vat = o.vat_rate == null ? (await this.getSettings()).defaultVat : o.vat_rate;
      const matching = rates.filter((t) => Math.abs(Number(t.rate) - vat) < 0.0001);
      if (!matching.length) throw new Error(`Geen btw-tarief van ${Math.round(vat * 100)}% gevonden in Teamleader.`);
      const tax = matching[0];
      let paymentTerm = null;
      try {
        const c = (await this.client.call(o.customer_type === 'company' ? 'companies.info' : 'contacts.info', { id: o.customer_id })).data;
        paymentTerm = c && c.payment_term ? c.payment_term : null;
      } catch (e) { /* standaardtermijn */ }
      const today = FMT_DAY.format(new Date());
      const body = plan.toDraftBody({
        customer: { type: o.customer_type, id: o.customer_id },
        departmentId: tax.department && tax.department.id,
        sectionTitle: o.title,
        lines: o.lines.map((l) => ({ description: l.description, quantity: l.quantity, amount: l.unitPrice, taxRateId: tax.id, productId: l.productId || undefined })),
        paymentTerm, invoiceDate: today, deliveryDate: deliveryDate || FMT_DAY.format(new Date(o.ready_at || Date.now())),
        productCategoryId: this.billing._ledgerCategoryId ? await this.billing._ledgerCategoryId(tax.department && tax.department.id) : null,
      });
      const draft = () => this.client.call('invoices.draft', body);
      // leveradres van een ander project op de klantfiche? dan eerst terug naar het klantadres
      const r = this.billing.delivery ? (await this.billing.delivery.draftWith({ customer: { type: o.customer_type, id: o.customer_id }, strict: false }, draft)).result : await draft();
      const invoiceId = r.data && r.data.id;
      await this.pool.query(`UPDATE loose_orders SET status = 'gefactureerd', invoice_id = $2, invoice_state = 'gemaakt', invoice_error = NULL,
        invoiced_at = now(), invoiced_by = $3, updated_at = now(), updated_by = $3 WHERE id = $1`, [o.id, invoiceId, author || null]);
      console.log(`[losse bestelling] ${o.number} -> conceptfactuur ${invoiceId}`);
      return { ok: true, invoiceId };
    } catch (e) {
      await this.pool.query(`UPDATE loose_orders SET invoice_state = 'fout', invoice_error = $2 WHERE id = $1`, [o.id, String(e.message).slice(0, 300)]);
      throw Object.assign(new Error(`Conceptfactuur niet gemaakt: ${e.message}`), { status: 502 });
    }
  }

  /** Manueel gefactureerd (bv. klant niet in Teamleader). */
  async markInvoiced(id, author) {
    const o = await this.get(id);
    if (o.status !== 'klaar') throw fail(409, 'Enkel een bestelling die klaar staat.');
    await this.pool.query(`UPDATE loose_orders SET status = 'gefactureerd', invoice_state = 'manueel', invoiced_at = now(), invoiced_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, author || null]);
    return this.get(o.id);
  }
}

module.exports = { LooseOrderService, cleanLines, totalOf, vatFromInvoice, STATUSES, DEFAULTS };
