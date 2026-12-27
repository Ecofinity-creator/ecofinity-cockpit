/**
 * Regieprojecten zonder Teamleader-deal. In de cockpit hangt elk project aan een rij in `deals`; een regieproject
 * krijgt daar een eigen rij met id "regie-<uuid>". Die deal bestaat NIET in Teamleader. attachRegieDeals() zorgt dat
 * de Teamleader-client dat weet: gegevens komen uit de cockpit, en het nep-id wordt nooit naar Teamleader gestuurd.
 */
const { randomUUID } = require('crypto');

const PREFIX = 'regie-';
const isRegieDeal = (id) => typeof id === 'string' && id.startsWith(PREFIX);
const newRegieDealId = () => PREFIX + randomUUID();

/** Vervangt verwijzingen naar regie-deals: uit lijsten (links) weg, als onderwerp (notitie) door de klant. */
async function scrub(value, customerOf) {
  const isRef = (v) => v && typeof v === 'object' && v.type === 'deal' && isRegieDeal(v.id);
  if (Array.isArray(value)) {
    const out = [];
    for (const v of value) if (!isRef(v) && !isRegieDeal(v)) out.push(await scrub(v, customerOf)); // eslint-disable-line no-await-in-loop
    return out;
  }
  if (!value || typeof value !== 'object') return value;
  if (isRef(value)) {
    const c = await customerOf(value.id);
    if (!c) throw Object.assign(new Error('Regieproject zonder klant.'), { status: 409 });
    return c;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) if (!isRegieDeal(v)) out[k] = await scrub(v, customerOf); // eslint-disable-line no-await-in-loop
  return out;
}

function attachRegieDeals(client, pool) {
  const original = client.call.bind(client);
  const departments = new Map();
  const rowOf = async (id) => {
    const r = (await pool.query('SELECT deal_id, customer, title, deal_closed_at::text AS closed, customer_tl_id, customer_tl_type FROM deals WHERE deal_id = $1', [id])).rows[0];
    if (!r) throw Object.assign(new Error('Regieproject niet gevonden.'), { status: 404 });
    return r;
  };
  const customerOf = async (id) => { const r = await rowOf(id); return r.customer_tl_id ? { type: r.customer_tl_type || 'contact', id: r.customer_tl_id } : null; };
  /** Zelfde vennootschap als op een echte deal van deze klant (anders kiest de facturatie de standaard). */
  const departmentOf = async (r) => {
    if (departments.has(r.deal_id)) return departments.get(r.deal_id);
    const sib = (await pool.query(`SELECT deal_id FROM deals WHERE (customer_tl_id = $1 OR customer_id = $1) AND deal_id NOT LIKE 'regie-%' ORDER BY deal_closed_at DESC LIMIT 1`, [r.customer_tl_id])).rows[0];
    if (!sib) return null;
    try { const d = (await original('deals.info', { id: sib.deal_id })).data; const dep = (d && d.department) || null; departments.set(r.deal_id, dep); return dep; } catch (e) { return null; }
  };

  client.call = async function call(action, body = {}, opts = {}) { // eslint-disable-line no-param-reassign
    if (!JSON.stringify(body || {}).includes(`"${PREFIX}`)) return original(action, body, opts);
    if (action.startsWith('deals.') && isRegieDeal(body.id)) {
      if (action !== 'deals.info') return { data: null }; // verzetten, bijwerken: er is niets in Teamleader
      const r = await rowOf(body.id); const customer = await customerOf(body.id);
      return { data: { id: r.deal_id, title: r.title, status: 'won', closed_at: r.closed, lead: { customer }, department: await departmentOf(r), quotations: [], custom_fields: [], web_url: null },
        included: customer ? { [customer.type]: [{ id: customer.id, name: r.customer }] } : {} };
    }
    if (action.endsWith('.list')) {
      const ids = body.filter && Array.isArray(body.filter.ids) ? body.filter.ids.filter((x) => !isRegieDeal(x)) : null;
      // lijst voor een deal die Teamleader niet kent: leeg (nooit zonder filter doorsturen, dat geeft alles terug)
      return ids && ids.length ? original(action, { ...body, filter: { ...body.filter, ids } }, opts) : { data: [] };
    }
    return original(action, await scrub(body, customerOf), opts);
  };
  return client;
}

module.exports = { attachRegieDeals, isRegieDeal, newRegieDealId, scrub };
