/**
 * Samengestelde artikelen: meerdere Teamleader-artikelen (en eventueel werkuren) die als één gewoon artikel in
 * Teamleader staan. Teamleader kent zelf geen samenstellingen: de onderdelen en de berekening staan hier.
 *  - aankoopprijs = som van de onderdelen (werkuren tellen niet mee: de kostprijs op offertes is enkel materiaal);
 *  - verkoopprijs = per onderdeel aankoopprijs + opslag van zijn productgroep (of eigen opslag), plus uren x uurtarief.
 * Naar Teamleader gaat er enkel iets als iemand op de knop klikt, met de bedragen die hij op dat moment zag.
 */
const { getTariffs } = require('../regie/tariffs');
const { getRegiePct } = require('./regiePrice');

const fail = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const UUID_RE = /^[0-9a-f-]{8,64}$/i;
const SETTINGS = 'samenstellingen'; const RUN_EVERY_MS = 24 * 3600000; const MAX_ITEMS = 60;
const txt = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const money = (m) => (m && m.amount != null && Number.isFinite(Number(m.amount)) ? Number(m.amount) : null);
/** Getal zoals getypt ("1,5"); leeg = null. */
function num(v, { max, label, zero = true }) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[€%\s]/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > max || (!zero && n === 0)) throw fail(400, `Geef een geldig getal bij ${label}.`);
  return n;
}

/** Prijs van een samenstelling (pure functie, getest). items: [{ quantity, purchase, markup }]; markup in % of null. */
function calc({ items = [], hours = 0, rate = 0 }) {
  let purchase = 0; let material = 0; const missing = { price: 0, group: 0 };
  for (const i of items) {
    if (i.purchase == null) missing.price += 1; else purchase += i.quantity * i.purchase;
    if (i.markup == null) missing.group += 1; else if (i.purchase != null) material += i.quantity * i.purchase * (1 + i.markup / 100);
  }
  const labour = r2((hours || 0) * (rate || 0)); const complete = items.length > 0 && !missing.price && !missing.group;
  return { purchase: r2(purchase), material: r2(material), labour, selling: r2(r2(material) + labour), missing, complete };
}

class AssemblyService {
  constructor({ pool, client, billing = null }) { Object.assign(this, { pool, client, billing }); this._busy = new Set(); this._lastRun = 0; }

  async _q(sql, p = []) { return (await this.pool.query(sql, p)).rows; }

  // ---------- productgroepen en artikelen ----------
  async settings() {
    const v = ((await this._q('SELECT value FROM settings WHERE key = $1', [SETTINGS]))[0] || {}).value || {};
    return { hourlyRate: v.hourlyRate != null ? Number(v.hourlyRate) : (await getTariffs(this.pool)).rate, regiePct: await getRegiePct(this.pool) };
  }

  /** Enkel wat meegegeven wordt, verandert: uurtarief of toeslag regie. */
  async saveSettings({ hourlyRate, regiePct } = {}) {
    const next = {};
    if (hourlyRate !== undefined || regiePct === undefined) { const n = num(hourlyRate, { max: 1000, label: 'het uurtarief', zero: false }); if (n == null) throw fail(400, 'Geef een uurtarief in.'); next.hourlyRate = r2(n); }
    if (regiePct !== undefined) { const n = num(regiePct, { max: 200, label: 'de toeslag regie' }); if (n == null) throw fail(400, 'Geef de toeslag voor regie in procent in (0 mag ook).'); next.regiePct = r2(n); }
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value', [SETTINGS, JSON.stringify(next)]);
    return this.overview();
  }

  async saveGroup({ id = null, name, markup } = {}, author = null) {
    const nm = txt(name, 80); if (!nm) throw fail(400, 'Geef de productgroep een naam.');
    const pct = num(markup, { max: 1000, label: 'de opslag' }); if (pct == null) throw fail(400, 'Geef de opslag in procent in.');
    if ((await this._q('SELECT 1 FROM product_groups WHERE lower(name) = lower($1) AND id <> $2', [nm, Number(id) || 0])).length) throw fail(409, 'Er is al een productgroep met die naam.');
    if (id == null) await this.pool.query('INSERT INTO product_groups (name, markup, updated_by) VALUES ($1,$2,$3)', [nm, pct, author]);
    else if (!(await this.pool.query('UPDATE product_groups SET name = $2, markup = $3, updated_by = $4, updated_at = now() WHERE id = $1', [Number(id) || 0, nm, pct, author])).rowCount) throw fail(404, 'Productgroep niet gevonden.');
    return this.overview();
  }

  async deleteGroup({ id } = {}) {
    const n = (await this._q('SELECT count(*)::int AS n FROM priced_products WHERE group_id = $1', [Number(id) || 0]))[0].n;
    if (n) throw fail(409, `Er ${n === 1 ? 'hangt nog 1 artikel' : `hangen nog ${n} artikelen`} aan deze productgroep.`);
    await this.pool.query('DELETE FROM product_groups WHERE id = $1', [Number(id) || 0]); return this.overview();
  }

  /** Zoeken in de artikelen van Teamleader; samenstellingen zelf kan je niet als onderdeel kiezen. */
  async search(q) {
    const term = txt(q, 80); if (term.length < 2) return { items: [] };
    const own = new Set((await this._q('SELECT tl_product_id AS id FROM assemblies WHERE tl_product_id IS NOT NULL')).map((r) => r.id));
    const res = await this.client.call('products.list', { filter: { term }, page: { size: 30, number: 1 } });
    return { items: ((res && res.data) || []).filter((p) => !own.has(p.id)).map((p) => ({ id: p.id, code: p.code || null, name: p.name || '' })) };
  }

  /** Artikel vers uit Teamleader lezen en bewaren. null = bestaat niet meer. */
  async _fetch(id) {
    let p; try { p = ((await this.client.call('products.info', { id })) || {}).data; } catch (e) { if (e.status === 404) p = null; else throw e; }
    if (!p) { await this.pool.query('UPDATE priced_products SET gone = TRUE WHERE product_id = $1', [id]); return null; }
    await this.pool.query(`INSERT INTO priced_products (product_id, code, name, purchase, unit, gone, fetched_at) VALUES ($1,$2,$3,$4,$5,FALSE,now())
      ON CONFLICT (product_id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, purchase = EXCLUDED.purchase, unit = EXCLUDED.unit, gone = FALSE, fetched_at = now()`,
    [id, p.code || null, txt(p.name, 300) || '(zonder naam)', money(p.purchase_price), (p.unit && p.unit.id && (await this._units()).get(p.unit.id)) || null]);
    return p;
  }

  async _units() {
    if (this._u && Date.now() - this._u.at < 6 * 3600000) return this._u.map;
    let map = new Map(); try { map = new Map((((await this.client.call('unitsOfMeasure.list', {})) || {}).data || []).map((u) => [u.id, u.name])); } catch (e) { return map; }
    this._u = { at: Date.now(), map }; return map;
  }

  async _product(id) {
    return (await this._q(`SELECT p.product_id AS id, p.code, p.name, p.purchase::float8 AS purchase, p.unit, p.gone, p.group_id AS "groupId", p.markup::float8 AS "ownMarkup", COALESCE(p.markup, g.markup)::float8 AS markup
      FROM priced_products p LEFT JOIN product_groups g ON g.id = p.group_id WHERE p.product_id = $1`, [id]))[0] || null;
  }

  async addProduct({ productId } = {}) {
    if (!UUID_RE.test(String(productId || ''))) throw fail(400, 'Kies een artikel.');
    if ((await this._q('SELECT 1 FROM assemblies WHERE tl_product_id = $1', [productId])).length) throw fail(409, 'Een samenstelling kan geen onderdeel zijn van een andere samenstelling.');
    if (!(await this._fetch(productId))) throw fail(404, 'Dit artikel bestaat niet meer in Teamleader.');
    return { product: await this._product(productId) };
  }

  /** Productgroep of eigen opslag van een artikel; geldt overal waar het artikel gebruikt wordt. */
  async setProduct({ productId, groupId, ownMarkup } = {}) {
    const p = await this._product(String(productId || '')); if (!p) throw fail(404, 'Artikel niet gevonden.');
    const g = groupId === undefined ? p.groupId : groupId ? Number(groupId) : null;
    if (g != null && !(await this._q('SELECT 1 FROM product_groups WHERE id = $1', [g])).length) throw fail(400, 'Productgroep niet gevonden.');
    const m = ownMarkup === undefined ? p.ownMarkup : num(ownMarkup, { max: 1000, label: 'de eigen opslag' });
    await this.pool.query('UPDATE priced_products SET group_id = $2, markup = $3 WHERE product_id = $1', [p.id, g, m]); return { product: await this._product(p.id) };
  }

  // ---------- samenstellingen ----------
  async overview() {
    const [groups, products, rows, items, settings] = await Promise.all([
      this._q('SELECT g.id, g.name, g.markup::float8 AS markup, (SELECT count(*)::int FROM priced_products p WHERE p.group_id = g.id) AS products FROM product_groups g ORDER BY lower(g.name)'),
      this._q(`SELECT p.product_id AS id, p.code, p.name, p.purchase::float8 AS purchase, p.unit, p.gone, p.group_id AS "groupId", p.markup::float8 AS "ownMarkup", COALESCE(p.markup, g.markup)::float8 AS markup, p.fetched_at AS "fetchedAt" FROM priced_products p LEFT JOIN product_groups g ON g.id = p.group_id`),
      this._q('SELECT * FROM assemblies WHERE NOT archived ORDER BY lower(name)'),
      this._q('SELECT assembly_id, product_id AS "productId", quantity::float8 AS quantity FROM assembly_items ORDER BY position, id'), this.settings()]);
    const byId = new Map(products.map((p) => [p.id, p]));
    const assemblies = rows.map((a) => {
      const its = items.filter((i) => i.assembly_id === a.id).map(({ productId, quantity }) => ({ productId, quantity })); const view = { hours: Number(a.hours), rate: a.hourly_rate == null ? null : Number(a.hourly_rate) };
      const price = calc({ hours: view.hours, rate: view.rate == null ? settings.hourlyRate : view.rate, items: its.map((i) => { const p = byId.get(i.productId); return { quantity: i.quantity, purchase: p.gone ? null : p.purchase, markup: p.markup }; }) });
      const pushed = a.tl_product_id ? { purchase: Number(a.pushed_purchase), selling: Number(a.pushed_selling), at: a.pushed_at, by: a.pushed_by } : null;
      const status = !price.complete ? 'onvolledig' : !pushed ? 'nieuw' : a.dirty || Math.abs(pushed.purchase - price.purchase) > 0.004 || Math.abs(pushed.selling - price.selling) > 0.004 ? 'gewijzigd' : 'ok';
      return { id: a.id, name: a.name, code: a.code, description: a.description || '', showItems: a.show_items, ...view, items: its, price, pushed, status, inTeamleader: !!a.tl_product_id, updatedBy: a.updated_by };
    });
    return { groups, products, assemblies, settings, lastRun: this.lastRun || null };
  }

  async save(b = {}, author = null) {
    const name = txt(b.name, 200); const code = txt(b.code, 60); if (!name) throw fail(400, 'Geef de samenstelling een naam.'); if (!code) throw fail(400, 'Geef de samenstelling een code, bv. SAM-STOP2.');
    const list = Array.isArray(b.items) ? b.items : []; if (!list.length || list.length > MAX_ITEMS) throw fail(400, `Kies 1 tot ${MAX_ITEMS} onderdelen.`);
    const items = list.map((i) => ({ id: String((i && i.productId) || ''), q: num(i && i.quantity, { max: 100000, label: 'de aantallen', zero: false }) }));
    if (items.some((i) => i.q == null)) throw fail(400, 'Vul bij elk onderdeel een aantal in.'); if (new Set(items.map((i) => i.id)).size !== items.length) throw fail(400, 'Hetzelfde onderdeel staat er twee keer in.');
    const known = new Set((await this._q('SELECT product_id FROM priced_products WHERE product_id = ANY($1)', [items.map((i) => i.id)])).map((r) => r.product_id)); if (items.some((i) => !known.has(i.id))) throw fail(400, 'Een van de onderdelen is niet gekend. Voeg het opnieuw toe.');
    const hours = num(b.hours, { max: 1000, label: 'de werkuren' }) || 0; const rate = num(b.rate, { max: 1000, label: 'het uurtarief' }); const id = b.id == null ? null : Number(b.id);
    if (id != null && this._busy.has(id)) throw fail(409, 'Deze samenstelling wordt net naar Teamleader gestuurd.');
    const c = await this.pool.connect(); let out;
    try {
      await c.query('BEGIN');
      if ((await c.query('SELECT 1 FROM assemblies WHERE lower(code) = lower($1) AND NOT archived AND id <> $2', [code, id || 0])).rows.length) throw fail(409, 'Er is al een samenstelling met die code.');
      const v = [name, code, txt(b.description, 2000) || null, b.showItems === true, hours, rate, author];
      if (id == null) out = (await c.query('INSERT INTO assemblies (name, code, description, show_items, hours, hourly_rate, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', v)).rows[0];
      else out = (await c.query('UPDATE assemblies SET name=$1, code=$2, description=$3, show_items=$4, hours=$5, hourly_rate=$6, updated_by=$7, updated_at=now(), dirty = tl_product_id IS NOT NULL WHERE id=$8 AND NOT archived RETURNING id', [...v, id])).rows[0];
      if (!out) throw fail(404, 'Samenstelling niet gevonden.');
      await c.query('DELETE FROM assembly_items WHERE assembly_id = $1', [out.id]);
      for (const [n, i] of items.entries()) await c.query('INSERT INTO assembly_items (assembly_id, position, product_id, quantity) VALUES ($1,$2,$3,$4)', [out.id, n, i.id, i.q]); // eslint-disable-line no-await-in-loop
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    return { id: out.id, ...(await this.overview()) };
  }

  /** Enkel uit de cockpit; het artikel in Teamleader blijft staan (het kan op offertes staan). */
  async remove({ id } = {}, author = null) {
    if (!(await this.pool.query('UPDATE assemblies SET archived = TRUE, updated_by = $2, updated_at = now() WHERE id = $1 AND NOT archived', [Number(id) || 0, author])).rowCount) throw fail(404, 'Samenstelling niet gevonden.');
    return this.overview();
  }

  /** Aankoopprijzen van alle gebruikte onderdelen opnieuw lezen. Wijzigt niets in Teamleader. */
  async refresh(ids = null) {
    const list = ids || (await this._q('SELECT DISTINCT i.product_id AS id FROM assembly_items i JOIN assemblies a ON a.id = i.assembly_id WHERE NOT a.archived')).map((r) => r.id);
    for (const id of list) await this._fetch(id); // eslint-disable-line no-await-in-loop
    if (!ids) this.lastRun = { at: new Date().toISOString(), products: list.length };
    return list.length;
  }

  async run() { if (Date.now() - this._lastRun < RUN_EVERY_MS) return { skipped: true }; this._lastRun = Date.now(); return { products: await this.refresh() }; }

  _description(a, byId) {
    const list = a.showItems ? a.items.map((i) => { const p = byId.get(i.productId); return `- ${String(i.quantity).replace('.', ',')}${p.unit ? ` ${p.unit}` : ' x'} ${p.name}`; }).join('\n') : '';
    return [a.description, list].filter(Boolean).join('\n\n') || null;
  }

  /** Artikel in Teamleader aanmaken of bijwerken. expected = prijzen die de gebruiker zag. */
  async push({ id, expected } = {}, author = null) {
    const n = Number(id); if (this._busy.has(n)) throw fail(409, 'Deze samenstelling wordt al verstuurd.'); this._busy.add(n);
    try {
      const find = async () => { const o = await this.overview(); const a = o.assemblies.find((x) => x.id === n); if (!a) throw fail(404, 'Samenstelling niet gevonden.'); return { a, byId: new Map(o.products.map((p) => [p.id, p])) }; };
      await this.refresh((await find()).a.items.map((i) => i.productId)); const { a, byId } = await find();
      if (a.status === 'onvolledig') throw fail(409, 'Nog niet volledig: elk onderdeel heeft een aankoopprijs en een productgroep nodig.');
      if (!expected || Math.abs(Number(expected.purchase) - a.price.purchase) > 0.004 || Math.abs(Number(expected.selling) - a.price.selling) > 0.004) throw fail(409, 'De prijzen zijn intussen gewijzigd. Kijk het nieuwe bedrag na en probeer opnieuw.');
      const row = (await this._q('SELECT tl_product_id FROM assemblies WHERE id = $1', [n]))[0]; let tl = row.tl_product_id;
      const eur = (v) => ({ amount: v, currency: 'EUR' }); const body = { name: a.name, code: a.code, description: this._description(a, byId), purchase_price: eur(a.price.purchase), selling_price: eur(a.price.selling) };
      // zelfde code al in gebruik? dan nooit een tweede artikel maken (ook na een onderbroken vorige poging)
      const same = (((await this.client.call('products.list', { filter: { term: a.code }, page: { size: 50, number: 1 } })) || {}).data || []).find((p) => p.id !== tl && String(p.code || '').trim().toLowerCase() === a.code.toLowerCase());
      if (same) throw fail(409, `In Teamleader bestaat al een artikel met code ${a.code}: "${same.name}". Kies een andere code.`);
      if (tl) {
        try { await this.client.call('products.info', { id: tl }); } catch (e) { if (e.status !== 404) throw e; await this.pool.query('UPDATE assemblies SET tl_product_id = NULL, pushed_at = NULL WHERE id = $1', [n]); throw fail(409, 'Dit artikel is in Teamleader gewist. Klik opnieuw om het terug aan te maken.'); }
        try { await this.client.call('products.update', { id: tl, ...body }); } catch (e) { throw fail(e.status && e.status < 500 ? 409 : 502, `Teamleader weigert de aanpassing: ${e.message}`); }
      } else {
        const dep = this.billing ? (((await this.billing._taxRates())[0] || {}).department || {}).id : null; const cat = this.billing ? await this.billing._ledgerCategoryId(dep) : null;
        try { tl = (await this.client.call('products.add', { ...body, ...(cat ? { product_category_id: cat } : {}) })).data.id; } catch (e) { throw fail(e.status && e.status < 500 ? 409 : 502, `Teamleader weigert het artikel: ${e.message}`); }
      }
      await this.pool.query('UPDATE assemblies SET tl_product_id = $2, pushed_purchase = $3, pushed_selling = $4, pushed_at = now(), pushed_by = $5, dirty = FALSE WHERE id = $1', [n, tl, a.price.purchase, a.price.selling, author]);
      await this.pool.query('INSERT INTO assembly_versions (assembly_id, tl_product_id, hours, labour, items) VALUES ($1,$2,$3,$4,$5)', [n, tl, a.hours, a.price.labour, JSON.stringify(a.items.map((i) => { const p = byId.get(i.productId); return { name: p.name, code: p.code, unit: p.unit, quantity: i.quantity }; }))]);
      console.log(`[samenstelling] ${a.code} -> ${tl} (${author || 'onbekend'})`);
      // nalezen wat Teamleader ervan gemaakt heeft
      const after = ((await this.client.call('products.info', { id: tl }).catch(() => null)) || {}).data; let warning = null;
      if (!after) warning = 'Verstuurd, maar nalezen lukte niet. Kijk het artikel even na in Teamleader.';
      else if (Math.abs((money(after.purchase_price) || 0) - a.price.purchase) > 0.004 || Math.abs((money(after.selling_price) || 0) - a.price.selling) > 0.004) { warning = `Verstuurd, maar Teamleader toont andere prijzen: aankoop ${money(after.purchase_price) == null ? 'leeg' : money(after.purchase_price)}, verkoop ${money(after.selling_price) == null ? 'leeg' : money(after.selling_price)}. Kijk het artikel na.`; await this.pool.query('UPDATE assemblies SET dirty = TRUE WHERE id = $1', [n]); }
      return { ok: true, warning, ...(await this.overview()) };
    } finally { this._busy.delete(n); }
  }
}

module.exports = { AssemblyService, calc };
