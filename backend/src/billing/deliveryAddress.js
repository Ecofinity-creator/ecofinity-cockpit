/**
 * Leveradres per project op de conceptfactuur.
 *
 * invoices.draft kent GEEN leveradres: Teamleader gebruikt het (enige) leveradres van de klantfiche.
 * Daarom zet de cockpit, vlak voor ze het concept maakt, het adres van het project op de klantfiche.
 *
 *  - contacts.update / companies.update VERVANGEN de volledige adressenlijst: we sturen altijd alle
 *    bestaande adressen mee en wijzigen enkel dat van type "delivery".
 *  - adres zetten + concept maken gebeurt per klant na elkaar (slot), zodat twee facturen voor
 *    verschillende werven van dezelfde klant elkaars adres niet kunnen krijgen.
 *  - lukt het adres niet, dan komt er geen factuur (liever geen dan een met een fout adres).
 */
const fail = (status, message) => Object.assign(new Error(message), { status });
const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const norm = (v) => clean(v, 300).toLowerCase();

/** Keuze uit de cockpit: { same:true } of { line1, postalCode, city, country }. Ongeldig -> 400. */
function parseChoice(input) {
  if (input == null) return null;
  if (typeof input !== 'object') throw fail(400, 'Ongeldig leveradres.');
  if (input.same === true) return { same: true };
  const a = { line_1: clean(input.line1, 200), postal_code: clean(input.postalCode, 20), city: clean(input.city, 100), country: clean(input.country || 'BE', 2).toUpperCase() };
  if (!a.line_1 || !a.postal_code || !a.city) throw fail(400, 'Vul het leveradres volledig in (straat en nummer, postcode, gemeente).');
  if (!/^[A-Z]{2}$/.test(a.country)) throw fail(400, 'Ongeldig land in het leveradres.');
  return { same: false, address: a };
}

const sameAddress = (a, b) => !!a && !!b && ['line_1', 'postal_code', 'city'].every((k) => norm(a[k]) === norm(b[k]))
  && norm(a.country || 'BE') === norm(b.country || 'BE');
const usable = (a) => !!(a && (a.line_1 || a.city));
const text = (a) => (usable(a) ? [a.line_1, [a.postal_code, a.city].filter(Boolean).join(' '), a.country && a.country !== 'BE' ? a.country : null].filter(Boolean).join(', ') : null);
const ofType = (cust, type) => { const x = ((cust && cust.addresses) || []).find((a) => a && a.type === type && usable(a.address)); return x ? x.address : null; };
const deliveryOf = (cust) => ofType(cust, 'delivery');
/** Facturatieadres van de klant; zonder apart facturatieadres het hoofdadres. */
const customerAddressOf = (cust) => ofType(cust, 'invoicing') || ofType(cust, 'primary');

/** Antwoordvorm van Teamleader -> aanvraagvorm (area_level_two { id } wordt area_level_two_id). */
function toRequest(a) {
  const out = { line_1: a.line_1 || null, postal_code: a.postal_code || null, city: a.city || null, country: a.country || 'BE' };
  if (a.addressee) out.addressee = a.addressee;
  const area = a.area_level_two_id || (a.area_level_two && a.area_level_two.id);
  if (area) out.area_level_two_id = area;
  return out;
}

/** Volledige adressenlijst met enkel het leveradres vervangen (pure functie, getest). */
function withDelivery(addresses, delivery) {
  return [...(addresses || []).filter((a) => a && a.address && a.type !== 'delivery').map((a) => ({ type: a.type, address: toRequest(a.address) })),
    { type: 'delivery', address: toRequest(delivery) }];
}

class DeliveryAddressService {
  constructor({ client, pool }) { this.client = client; this.pool = pool; this._locks = new Map(); }

  async _customer(c) { return (await this.client.call(c.type === 'company' ? 'companies.info' : 'contacts.info', { id: c.id })).data || {}; }

  async saved(projectId) {
    const r = (await this.pool.query('SELECT * FROM project_delivery_addresses WHERE project_id = $1', [projectId])).rows[0];
    if (!r) return null;
    return r.same_as_customer ? { same: true } : { same: false, address: { line_1: r.line_1, postal_code: r.postal_code, city: r.city, country: r.country || 'BE' } };
  }

  async save(projectId, choice, author) {
    const a = choice.address || {};
    await this.pool.query(
      `INSERT INTO project_delivery_addresses (project_id, same_as_customer, line_1, postal_code, city, country, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (project_id) DO UPDATE SET same_as_customer = EXCLUDED.same_as_customer, line_1 = EXCLUDED.line_1,
         postal_code = EXCLUDED.postal_code, city = EXCLUDED.city, country = EXCLUDED.country, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [projectId, !!choice.same, a.line_1 || null, a.postal_code || null, a.city || null, a.country || null, author || null]);
  }

  /** Staat er op de klantfiche een leveradres dat de cockpit voor een (ander) project zette? */
  async _fromOtherProject(customer, projectId, current) {
    if (!current) return false;
    const rows = (await this.pool.query(
      `SELECT line_1, postal_code, city, country FROM project_delivery_addresses
        WHERE customer_id = $1 AND applied_at IS NOT NULL AND NOT same_as_customer AND project_id <> $2`, [customer.id, projectId || ''])).rows;
    return rows.some((r) => sameAddress(r, current));
  }

  /**
   * Bekende adressen van deze klant om uit te kiezen: klantfiche + leveradressen van zijn andere projecten.
   * Het klantadres zelf zit er niet bij (daarvoor is het vinkje), dubbels ook niet.
   */
  async _known(customer, projectId, cust, own) {
    const rows = (await this.pool.query(
      `SELECT a.line_1, a.postal_code, a.city, a.country, p.project_title
         FROM project_delivery_addresses a
         LEFT JOIN projects p ON p.project_id = a.project_id
         LEFT JOIN deals d ON d.deal_id = p.deal_id
        WHERE (a.customer_id = $1 OR d.customer_tl_id = $1 OR d.customer_id = $1) AND NOT a.same_as_customer AND a.project_id <> $2
        ORDER BY a.updated_at DESC LIMIT 20`, [customer.id, projectId || '']).catch(() => ({ rows: [] }))).rows;
    const all = [...rows.map((r) => ({ address: r, source: r.project_title || 'ander project' })),
      ...((cust && cust.addresses) || []).filter((a) => a && a.address).map((a) => ({ address: a.address, source: 'klantfiche' }))];
    const out = [];
    for (const { address: x, source } of all) {
      if (!x.line_1 || !x.postal_code || !x.city || sameAddress(x, own) || out.some((o) => sameAddress(o.address, x))) continue;
      out.push({ address: { line_1: x.line_1, postal_code: x.postal_code, city: x.city, country: x.country || 'BE' }, source });
    }
    return out;
  }

  /** Gegevens voor het invulblok in de cockpit (schrijft niets). */
  async info(projectId, customer) {
    const saved = await this.saved(projectId);
    if (!customer) return { error: 'De deal heeft geen klant.' };
    const cust = await this._customer(customer);
    const own = customerAddressOf(cust); const current = deliveryOf(cust);
    const base = { customerAddress: text(own) };
    const known = await this._known(customer, projectId, cust, own);
    if (known.length) base.knownAddresses = known;
    if (saved) return { ...base, choice: saved };
    if (!current || sameAddress(current, own)) return { ...base, choice: { same: true } };
    if (await this._fromOtherProject(customer, projectId, current)) return { ...base, choice: { same: false, address: null }, otherProject: text(current) };
    return { ...base, choice: { same: false, address: current }, fromCustomer: true };
  }

  /** Andere cockpitfacturen van deze klant die nog concept zijn en een ander leveradres moeten hebben. */
  async _openDrafts(customer, projectId, target, own) {
    const rows = (await this.pool.query(
      `SELECT i.invoice_id, i.label, a.same_as_customer, a.line_1, a.postal_code, a.city, a.country, p.project_title
         FROM project_delivery_addresses a JOIN cockpit_invoices i ON i.project_id = a.project_id
         LEFT JOIN projects p ON p.project_id = a.project_id
        WHERE a.customer_id = $1 AND a.applied_at IS NOT NULL AND a.project_id <> $2 AND i.invoice_id IS NOT NULL
        ORDER BY i.created_at DESC LIMIT 10`, [customer.id, projectId || ''])).rows;
    const out = [];
    for (const r of rows) {
      if (sameAddress(r.same_as_customer ? own : r, target)) continue;
      // eslint-disable-next-line no-await-in-loop
      const inv = await this.client.call('invoices.info', { id: r.invoice_id }).catch(() => null);
      if (inv && inv.data && inv.data.status === 'draft') out.push(`${r.project_title || 'ander project'} (${r.label || 'factuur'})`);
    }
    return out;
  }

  /**
   * Leveradres op de klantfiche zetten en daarna fn() (het concept maken), per klant na elkaar.
   *  - project met keuze: dat adres (of het klantadres);
   *  - project zonder keuze: klantfiche ongemoeid, behalve als er een adres van een ander project staat -> weigeren;
   *  - project null (losse bestelling / interventie zonder project): adres van een ander project -> klantadres.
   * @returns {{ result, deliveryAddress, warnings }}
   */
  async draftWith({ customer, projectId = null, strict = true }, fn) {
    const key = `${customer.type}:${customer.id}`;
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._draftWith({ customer, projectId, strict }, fn));
    this._locks.set(key, run);
    try { return await run; } finally { if (this._locks.get(key) === run) this._locks.delete(key); }
  }

  async _draftWith({ customer, projectId, strict }, fn) {
    const warnings = [];
    let applied = null;
    try {
      applied = await this._apply(customer, projectId, strict, warnings);
    } catch (err) {
      throw Object.assign(new Error(`Leveradres kon niet juist gezet worden: ${err.message}`), { status: err.status });
    }
    return { result: await fn(), deliveryAddress: applied, warnings };
  }

  async _apply(customer, projectId, strict, warnings) {
    let choice = projectId ? await this.saved(projectId) : null;
    const hadChoice = !!choice;
    const cust = await this._customer(customer);
    const own = customerAddressOf(cust); const current = deliveryOf(cust);
    if (!choice) {
      if (!(await this._fromOtherProject(customer, projectId, current))) return text(current);
      if (strict) throw fail(409, 'op de klantfiche staat het leveradres van een ander project. Kies eerst het leveradres van dit project.');
      choice = { same: true };
    }
    const target = choice.same ? own : choice.address;
    if (!usable(target)) throw fail(409, 'de klant heeft geen adres in Teamleader.');
    if (!sameAddress(current, target)) {
      await this.client.call(customer.type === 'company' ? 'companies.update' : 'contacts.update', { id: customer.id, addresses: withDelivery(cust.addresses, target) });
      const open = await this._openDrafts(customer, projectId, target, own).catch(() => []);
      if (open.length) warnings.push(`Van deze klant staat nog een concept open met een ander leveradres: ${open.join(', ')}. Kijk het adres daar na voor je boekt.`);
    }
    if (hadChoice) {
      await this.pool.query('UPDATE project_delivery_addresses SET customer_type = $2, customer_id = $3, applied_at = now() WHERE project_id = $1', [projectId, customer.type, customer.id]);
    }
    return text(target);
  }
}

module.exports = { DeliveryAddressService, parseChoice, withDelivery, sameAddress, customerAddressOf, text };
