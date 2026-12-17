/**
 * Voorraad: grote stukken (warmtepompen, omvormers, batterijen, panelen …) die Ecofinity op voorraad
 * koopt omdat de prijs goed is, en die later aan bestellingen (projecten) toegewezen worden.
 *
 *  - Aankoop = partij: artikel (uit Materiaal & leveranciers), aantal, aankoopprijs/stuk, status
 *    besteld -> binnen (of geannuleerd).
 *  - Toewijzing = x stuks voor een project. Ze worden uit de partijen genomen, oudste eerst (FIFO),
 *    zodat elke toewijzing de echte aankoopprijs kent.
 *  - Gereserveerd wordt automatisch "verbruikt" zodra het project in Uitvoering afgewerkt (06) of
 *    later staat, of afgesloten is. Tot dan kan een toewijzing ongedaan gemaakt worden.
 *  - Telling: de werkelijke hoeveelheid in het magazijn ingeven; het verschil wordt met een reden
 *    gelogd (afboeking of teruggevonden).
 *
 * Voorstellen: de materiaallijnen van de aanvaarde offerte worden vergeleken met de voorraadartikels
 * (Teamleader-artikel, naam of extra herkenningstekst). Er wordt nooit automatisch toegewezen.
 */
const { pickAcceptedQuotation } = require('../billing/billingPlan');
const { isMaterial } = require('../projects/materialFicheService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const txt = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/** Positief aantal (max. 2 decimalen); anders fout. */
function qtyOf(v, { allowZero = false } = {}) {
  const n = Number(String(v == null ? '' : v).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0) || n > 100000) throw fail(400, 'Ongeldig aantal.');
  return r2(n);
}
/** Bedrag ("1.234,56" / "1234.56" / leeg) -> getal of null. */
function priceOf(v) {
  if (v == null || v === '') return null;
  let s = String(v).replace(/[€\s\u00a0]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) throw fail(400, 'Ongeldige prijs.');
  return r2(n);
}
function dateOf(v) {
  if (v == null || v === '') return null;
  const d = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw fail(400, 'Ongeldige datum.');
  return d;
}
const intId = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw fail(400, 'Ongeldig ID.'); return n; };

/** Verbruikt: project in Uitvoering afgewerkt of later, of afgesloten (SQL-uitdrukking op alias p). */
const CONSUMED_SQL = `(p.closed OR p.current_phase_code IN ('06','07'))`;

/** Platte, vergelijkbare tekst. */
const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\*\*|__|`/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** Materiaallijnen van een offerte met aantal, Teamleader-artikel en kostprijs per stuk (pure functie, getest). */
function quoteMaterialLines(quotation) {
  if (!quotation) return [];
  const out = [];
  let i = 0;
  const strict = (quotation.grouped_lines || []).some((g) => (g.line_items || []).some((l) => l.purchase_price && Number(l.purchase_price.amount) > 0));
  for (const g of quotation.grouped_lines || []) {
    for (const l of g.line_items || []) {
      i += 1;
      if (/^(werk|werken|werkuren|arbeid|plaatsing|montage)$/i.test(String((g.section && g.section.title) || '').trim())) continue;
      if (!isMaterial(l, strict)) continue;
      const description = String(l.description || '').replace(/\*\*|__|`/g, '').trim().slice(0, 300);
      if (!description) continue;
      const pp = l.purchase_price && l.purchase_price.amount != null ? Number(l.purchase_price.amount) : null;
      out.push({
        key: `${i}`,
        description,
        quantity: l.quantity == null ? null : Number(l.quantity),
        productId: (l.product && l.product.id) || l.product_id || null,
        unitCost: pp != null && Number.isFinite(pp) && pp > 0 ? r2(pp) : null,
      });
    }
  }
  return out;
}

/** Welk voorraadartikel hoort bij deze offertelijn? (pure functie, getest) */
function matchItem(line, items) {
  if (line.productId) {
    const hit = items.find((it) => it.tl_product_id && it.tl_product_id === line.productId);
    if (hit) return hit;
  }
  const d = ` ${norm(line.description)} `;
  const scored = [];
  for (const it of items) {
    const terms = [it.name, ...String(it.match_terms || '').split('\n')].map(norm).filter((t) => t.length >= 3);
    const best = Math.max(0, ...terms.filter((t) => d.includes(` ${t} `) || d.includes(` ${t}`)).map((t) => t.length));
    if (best) scored.push([best, it]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.length ? scored[0][1] : null;
}

class StockService {
  constructor({ pool, getClient = () => null }) {
    this.pool = pool; this.getClient = getClient;
    this._quotes = new Map(); // deal-id -> { lines, at }
  }

  /** Partijen met wat er nog vrij is (aantal + correcties − toewijzingen). */
  async _lots(where = 'TRUE', vals = []) {
    return (await this.pool.query(`
      SELECT sp.*, to_char(sp.purchased_on, 'YYYY-MM-DD') AS purchased, m.name AS material_name, m.grp AS material_group,
             s.name AS supplier_name,
             COALESCE((SELECT sum(a.quantity) FROM stock_adjustments a WHERE a.purchase_id = sp.id), 0) AS adjusted,
             COALESCE((SELECT sum(sa.quantity) FROM stock_allocations sa WHERE sa.purchase_id = sp.id), 0) AS allocated,
             COALESCE((SELECT sum(sa.quantity) FROM stock_allocations sa JOIN projects p ON p.project_id = sa.project_id
                        WHERE sa.purchase_id = sp.id AND ${CONSUMED_SQL}), 0) AS consumed
        FROM stock_purchases sp
        JOIN material_items m ON m.id = sp.material_item_id
        LEFT JOIN suppliers s ON s.id = sp.supplier_id
       WHERE ${where}
       ORDER BY sp.purchased_on, sp.id`, vals)).rows.map((r) => {
      const qty = Number(r.quantity) + Number(r.adjusted);
      return { ...r, quantity: Number(r.quantity), adjusted: Number(r.adjusted), allocated: Number(r.allocated), consumed: Number(r.consumed),
        unit_price: r.unit_price == null ? null : Number(r.unit_price), free: r2(qty - Number(r.allocated)) };
    });
  }

  /** Overzicht per artikel + partijen. */
  async overview() {
    const lots = await this._lots(`sp.status <> 'geannuleerd'`);
    const allocs = (await this.pool.query(`
      SELECT sa.*, sp.material_item_id, sp.unit_price, p.deal_id, p.current_phase_code, p.closed, ${CONSUMED_SQL} AS consumed,
             COALESCE(p.project_title, d.title) AS project_title, d.customer, d.priority_rank
        FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id
        LEFT JOIN projects p ON p.project_id = sa.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id
       ORDER BY sa.created_at`)).rows;
    const items = new Map();
    for (const l of lots) {
      if (!items.has(l.material_item_id)) {
        items.set(l.material_item_id, { materialItemId: l.material_item_id, name: l.material_name, group: l.material_group,
          inStock: 0, onOrder: 0, reserved: 0, consumed: 0, free: 0, freeInStock: 0, stockValue: 0, freeValue: 0, lots: [], projects: [] });
      }
      const it = items.get(l.material_item_id);
      const qty = l.quantity + l.adjusted;
      const lotAllocs = allocs.filter((a) => a.purchase_id === l.id);
      const reservedHere = lotAllocs.filter((a) => !a.consumed).reduce((s, a) => s + Number(a.quantity), 0);
      if (l.status === 'binnen') {
        it.inStock += qty - l.consumed;                  // fysiek in het magazijn (ook gereserveerd)
        it.freeInStock += l.free;
        it.stockValue += (qty - l.consumed) * (l.unit_price || 0);
      } else {
        it.onOrder += qty;
      }
      it.reserved += reservedHere; it.consumed += l.consumed; it.free += l.free;
      it.freeValue += l.free * (l.unit_price || 0);
      it.lots.push({ id: l.id, status: l.status, purchased: l.purchased, quantity: l.quantity, adjusted: l.adjusted, allocated: l.allocated,
        consumed: l.consumed, free: l.free, unit_price: l.unit_price, supplier_id: l.supplier_id, supplier_name: l.supplier_name,
        order_ref: l.order_ref, note: l.note, created_by: l.created_by, received_at: l.received_at, received_by: l.received_by });
    }
    for (const a of allocs) {
      const it = items.get(a.material_item_id); if (!it) continue;
      let pr = it.projects.find((x) => x.projectId === a.project_id);
      if (!pr) {
        pr = { projectId: a.project_id, dealId: a.deal_id, customer: a.customer || (a.deal_id ? 'Onbekende klant' : 'Project niet (meer) gevonden'),
          title: a.project_title, priority: a.priority_rank, phaseCode: a.current_phase_code, consumed: !!a.consumed, quantity: 0, stockValue: 0 };
        it.projects.push(pr);
      }
      pr.quantity = r2(pr.quantity + Number(a.quantity));
      pr.stockValue = r2(pr.stockValue + Number(a.quantity) * Number(a.unit_price || 0));
    }
    const list = [...items.values()].map((it) => ({
      ...it, inStock: r2(it.inStock), onOrder: r2(it.onOrder), reserved: r2(it.reserved), consumed: r2(it.consumed),
      free: r2(it.free), freeInStock: r2(it.freeInStock), stockValue: r2(it.stockValue), freeValue: r2(it.freeValue),
      projects: it.projects.sort((a, b) => Number(a.consumed) - Number(b.consumed) || (a.priority || 1e9) - (b.priority || 1e9)),
    })).sort((a, b) => a.name.localeCompare(b.name, 'nl'));
    return { items: list, cancelled: (await this._lots(`sp.status = 'geannuleerd'`)).slice(-30) };
  }

  /**
   * Voor Financieel: waarde (aankoopprijs) van de voorraad die fysiek bij ons ligt, opgesplitst in vrij
   * en per project gereserveerd, zodat Financieel geen dubbel telt met "materiaal bij ons".
   */
  async valuation() {
    const lots = await this._lots(`sp.status = 'binnen'`);
    let freeValue = 0;
    for (const l of lots) freeValue += l.free * (l.unit_price || 0);
    const res = (await this.pool.query(`
      SELECT sa.project_id, sum(sa.quantity * COALESCE(sp.unit_price, 0)) AS v
        FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id
        LEFT JOIN projects p ON p.project_id = sa.project_id
       WHERE sp.status = 'binnen' AND NOT COALESCE(${CONSUMED_SQL}, false)
       GROUP BY sa.project_id`)).rows;
    const reservedValue = {};
    for (const r of res) reservedValue[r.project_id] = r2(r.v);
    return { freeValue: r2(freeValue), reservedValue };
  }

  /** Voorraadartikels (alles waarvan ooit iets op voorraad gekocht werd) voor keuzelijsten. */
  async _stockItems() {
    return (await this.pool.query(`
      SELECT m.id, m.name, m.grp, m.tl_product_id, m.match_terms FROM material_items m
       WHERE EXISTS (SELECT 1 FROM stock_purchases sp WHERE sp.material_item_id = m.id AND sp.status <> 'geannuleerd')
       ORDER BY m.name`)).rows;
  }

  // ---------------- aankopen ----------------

  async createPurchase(b = {}, author) {
    let itemId = b.materialItemId ? intId(b.materialItemId) : null;
    if (!itemId) {
      const name = txt(b.materialName, 200);
      if (!name) throw fail(400, 'Welk artikel?');
      const ex = (await this.pool.query('SELECT id FROM material_items WHERE lower(name) = lower($1) ORDER BY id LIMIT 1', [name])).rows[0];
      itemId = ex ? ex.id : (await this.pool.query(
        `INSERT INTO material_items (grp, name, created_by) VALUES ($1,$2,$3) RETURNING id`, [txt(b.group, 80) || 'Voorraad', name, author || null])).rows[0].id;
    } else if (!(await this.pool.query('SELECT 1 FROM material_items WHERE id = $1', [itemId])).rows.length) {
      throw fail(400, 'Dit artikel staat niet (meer) in de materiaallijst.');
    }
    const supplierId = b.supplierId ? intId(b.supplierId) : null;
    const status = b.received ? 'binnen' : 'besteld';
    const r = await this.pool.query(`
      INSERT INTO stock_purchases (material_item_id, supplier_id, quantity, unit_price, purchased_on, status, order_ref, note, created_by, received_at, received_by)
      VALUES ($1,$2,$3,$4,COALESCE($5::date, current_date),$6,$7,$8,$9, CASE WHEN $6 = 'binnen' THEN now() END, CASE WHEN $6 = 'binnen' THEN $9 END) RETURNING id`,
    [itemId, supplierId, qtyOf(b.quantity), priceOf(b.unitPrice), dateOf(b.purchasedOn), status, txt(b.orderRef, 120), txt(b.note, 500), author || null]);
    return { id: r.rows[0].id, materialItemId: itemId };
  }

  async updatePurchase(id, b = {}, author) {
    const n = intId(id);
    const [lot] = await this._lots('sp.id = $1', [n]);
    if (!lot) throw fail(404, 'Aankoop niet gevonden.');
    if (b.action === 'received') {
      if (lot.status !== 'besteld') throw fail(400, 'Enkel een bestelde partij kan binnenkomen.');
      await this.pool.query(`UPDATE stock_purchases SET status = 'binnen', received_at = now(), received_by = $2 WHERE id = $1`, [n, author || null]);
      return { ok: true };
    }
    if (b.action === 'cancel') {
      if (lot.allocated > 0) throw fail(409, 'Er zijn al stukken uit deze partij toegewezen. Maak die toewijzingen eerst ongedaan.');
      await this.pool.query(`UPDATE stock_purchases SET status = 'geannuleerd', cancelled_at = now(), cancelled_by = $2,
        note = concat_ws(' · ', note, $3::text) WHERE id = $1`, [n, author || null, txt(b.reason, 200) ? `geannuleerd: ${txt(b.reason, 200)}` : null]);
      return { ok: true };
    }
    const sets = []; const vals = [n];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if ('quantity' in b) {
      const q = qtyOf(b.quantity);
      if (q + lot.adjusted < lot.allocated) throw fail(409, `Er zijn al ${lot.allocated} stuks uit deze partij toegewezen.`);
      set('quantity', q);
    }
    if ('unitPrice' in b) set('unit_price', priceOf(b.unitPrice));
    if ('supplierId' in b) set('supplier_id', b.supplierId ? intId(b.supplierId) : null);
    if ('purchasedOn' in b) set('purchased_on', dateOf(b.purchasedOn) || lot.purchased);
    if ('orderRef' in b) set('order_ref', txt(b.orderRef, 120));
    if ('note' in b) set('note', txt(b.note, 500));
    if (!sets.length) throw fail(400, 'Niets te wijzigen.');
    await this.pool.query(`UPDATE stock_purchases SET ${sets.join(', ')} WHERE id = $1`, vals);
    return { ok: true };
  }

  // ---------------- toewijzen ----------------

  async _projectRow(projectId) {
    const id = String(projectId || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldig project.');
    const p = (await this.pool.query(`SELECT p.project_id, p.deal_id, p.closed, p.current_phase_code, ${CONSUMED_SQL} AS consumed
      FROM projects p WHERE p.project_id = $1`, [id])).rows[0];
    if (!p) throw fail(404, 'Project niet gevonden.');
    return p;
  }

  /** x stuks van een artikel aan een project toewijzen, uit de partijen (binnen eerst, dan oudste eerst). */
  async allocate(projectId, b = {}, author) {
    const p = await this._projectRow(projectId);
    if (p.consumed) throw fail(409, 'Dit project is al uitgevoerd: niets meer toe te wijzen.');
    const itemId = intId(b.materialItemId);
    let need = qtyOf(b.quantity);
    const quoteUnitCost = priceOf(b.quoteUnitCost);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(4711, $1)', [itemId]); // geen dubbele toewijzing bij gelijktijdig klikken
      const lots = (await client.query(`
        SELECT sp.id, sp.status, sp.quantity + COALESCE((SELECT sum(a.quantity) FROM stock_adjustments a WHERE a.purchase_id = sp.id), 0)
               - COALESCE((SELECT sum(sa.quantity) FROM stock_allocations sa WHERE sa.purchase_id = sp.id), 0) AS free
          FROM stock_purchases sp WHERE sp.material_item_id = $1 AND sp.status IN ('binnen','besteld')
         ORDER BY CASE sp.status WHEN 'binnen' THEN 0 ELSE 1 END, sp.purchased_on, sp.id`, [itemId])).rows;
      const total = lots.reduce((s, l) => s + Math.max(0, Number(l.free)), 0);
      if (total + 1e-9 < need) throw fail(409, total > 0 ? `Er zijn maar ${r2(total)} stuks vrij.` : 'Er is niets vrij van dit artikel.');
      const made = [];
      for (const l of lots) {
        if (need <= 0) break;
        const take = r2(Math.min(need, Number(l.free)));
        if (take <= 0) continue;
        // eslint-disable-next-line no-await-in-loop
        const r = await client.query(`INSERT INTO stock_allocations (purchase_id, project_id, quantity, quote_unit_cost, note, created_by)
          VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [l.id, p.project_id, take, quoteUnitCost, txt(b.note, 300), author || null]);
        made.push({ id: r.rows[0].id, purchaseId: l.id, quantity: take, fromOrder: l.status === 'besteld' });
        need = r2(need - take);
      }
      // een offertelijn die we nog niet herkenden: onthouden voor de volgende keer
      if (b.learn && (b.learn.productId || b.learn.description)) {
        if (b.learn.productId && /^[0-9a-f-]{8,64}$/i.test(String(b.learn.productId))) {
          await client.query('UPDATE material_items SET tl_product_id = $2 WHERE id = $1 AND tl_product_id IS NULL', [itemId, String(b.learn.productId)]);
        } else if (b.learn.description) {
          const term = txt(String(b.learn.description).split('\n')[0], 120);
          if (term) await client.query(`UPDATE material_items SET match_terms = concat_ws(E'\n', NULLIF(match_terms, ''), $2::text) WHERE id = $1
            AND position(lower($2::text) in lower(COALESCE(match_terms, ''))) = 0`, [itemId, term]);
        }
      }
      await client.query('COMMIT');
      return { ok: true, allocations: made };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  }

  /** Toewijzingen van een project voor één artikel (of één toewijzing) ongedaan maken. */
  async unallocate(projectId, b = {}) {
    const p = await this._projectRow(projectId);
    if (p.consumed) throw fail(409, 'Dit project is al uitgevoerd: het materiaal is verbruikt.');
    let r;
    if (b.allocationId) r = await this.pool.query('DELETE FROM stock_allocations WHERE id = $1 AND project_id = $2', [intId(b.allocationId), p.project_id]);
    else {
      const itemId = intId(b.materialItemId);
      r = await this.pool.query(`DELETE FROM stock_allocations sa USING stock_purchases sp
        WHERE sp.id = sa.purchase_id AND sa.project_id = $1 AND sp.material_item_id = $2`, [p.project_id, itemId]);
    }
    return { ok: true, removed: r.rowCount };
  }

  async _quoteLines(dealId) {
    const c = this._quotes.get(dealId);
    if (c && Date.now() - c.at < 30 * 60 * 1000) return c;
    const client = this.getClient();
    if (!client || !dealId) return { lines: null, error: client ? null : 'Geen Teamleader-koppeling.' };
    let out;
    try {
      const d = (await client.call('deals.info', { id: dealId })).data || {};
      const qs = [];
      for (const q of d.quotations || []) {
        // eslint-disable-next-line no-await-in-loop
        try { qs.push((await client.call('quotations.info', { id: q.id })).data); } catch (e) { console.warn('[voorraad] offerte:', e.message); }
      }
      const acc = pickAcceptedQuotation(qs);
      out = { lines: acc ? quoteMaterialLines(acc) : null, quotation: acc ? acc.name || null : null, at: Date.now() };
    } catch (e) {
      return { lines: null, error: `Offerte niet op te halen: ${e.message}` };
    }
    this._quotes.set(dealId, out);
    return out;
  }

  /** Projectblok: wat er al uit voorraad komt + voorstellen uit de offerte. */
  async forProject(projectId) {
    const p = await this._projectRow(projectId);
    const allocs = (await this.pool.query(`
      SELECT sa.id, sa.quantity, sa.quote_unit_cost, sa.created_by, sa.created_at, sa.purchase_id, sp.status AS lot_status, sp.unit_price,
             to_char(sp.purchased_on, 'YYYY-MM-DD') AS purchased, sp.material_item_id, m.name AS material_name
        FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id JOIN material_items m ON m.id = sp.material_item_id
       WHERE sa.project_id = $1 ORDER BY sa.created_at`, [p.project_id])).rows.map((a) => ({
      ...a, quantity: Number(a.quantity), unit_price: a.unit_price == null ? null : Number(a.unit_price),
      quote_unit_cost: a.quote_unit_cost == null ? null : Number(a.quote_unit_cost),
    }));
    const stockItems = await this._stockItems();
    const free = new Map();
    for (const l of await this._lots(`sp.status IN ('binnen','besteld')`)) {
      const f = free.get(l.material_item_id) || { free: 0, freeInStock: 0 };
      f.free = r2(f.free + Math.max(0, l.free)); if (l.status === 'binnen') f.freeInStock = r2(f.freeInStock + Math.max(0, l.free));
      free.set(l.material_item_id, f);
    }
    const items = stockItems.map((it) => ({ materialItemId: it.id, name: it.name, ...(free.get(it.id) || { free: 0, freeInStock: 0 }) }));
    const q = p.consumed ? { lines: null } : await this._quoteLines(p.deal_id);
    const suggestions = [];
    if (q.lines) {
      for (const line of q.lines) {
        const it = matchItem(line, stockItems);
        const have = it ? allocs.filter((a) => a.material_item_id === it.id).reduce((s, a) => s + a.quantity, 0) : 0;
        const f = it ? (free.get(it.id) || { free: 0, freeInStock: 0 }) : null;
        const want = line.quantity != null && line.quantity > 0 ? r2(line.quantity - have) : null;
        suggestions.push({
          key: line.key, description: line.description, quantity: line.quantity, productId: line.productId, quote_unit_cost: line.unitCost,
          materialItemId: it ? it.id : null, material_name: it ? it.name : null, already: r2(have),
          free: f ? f.free : 0, freeInStock: f ? f.freeInStock : 0,
          suggest: it && want != null && want > 0 && f && f.free > 0 ? r2(Math.min(want, f.free)) : 0,
        });
      }
    }
    return { projectId: p.project_id, consumed: !!p.consumed, allocations: allocs, items, quotation: q.quotation || null, quoteError: q.error || null, suggestions };
  }

  /** Telling: werkelijke hoeveelheid in het magazijn voor een artikel; het verschil wordt gelogd. */
  async count(materialItemId, b = {}, author) {
    const itemId = intId(materialItemId);
    const counted = qtyOf(b.counted, { allowZero: true });
    const reason = txt(b.reason, 300);
    if (!reason) throw fail(400, 'Geef een reden (bv. telling, breuk, zoek, teruggevonden).');
    const lots = (await this._lots(`sp.material_item_id = $1 AND sp.status = 'binnen'`, [itemId]));
    if (!lots.length) throw fail(400, 'Van dit artikel is nog niets binnen.');
    const physical = r2(lots.reduce((s, l) => s + l.quantity + l.adjusted - l.consumed, 0));
    let diff = r2(counted - physical);
    if (diff === 0) return { ok: true, diff: 0, physical };
    if (diff > 0) {
      const last = lots[lots.length - 1];
      await this.pool.query('INSERT INTO stock_adjustments (purchase_id, quantity, reason, created_by) VALUES ($1,$2,$3,$4)', [last.id, diff, reason, author || null]);
      return { ok: true, diff, physical };
    }
    const freeTotal = lots.reduce((s, l) => s + Math.max(0, l.free), 0);
    if (freeTotal + 1e-9 < -diff) {
      throw fail(409, `Er ontbreken ${-diff} stuks, maar maar ${r2(freeTotal)} ervan zijn vrij: er ontbreken dus ook gereserveerde stukken. Maak eerst een toewijzing ongedaan.`);
    }
    for (const l of lots) {
      if (diff >= 0) break;
      const take = r2(Math.min(-diff, Math.max(0, l.free)));
      if (take <= 0) continue;
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('INSERT INTO stock_adjustments (purchase_id, quantity, reason, created_by) VALUES ($1,$2,$3,$4)', [l.id, -take, reason, author || null]);
      diff = r2(diff + take);
    }
    return { ok: true, diff: r2(counted - physical), physical };
  }

  async history(materialItemId) {
    const itemId = intId(materialItemId);
    return (await this.pool.query(`
      SELECT 'correctie' AS kind, a.created_at AS at, a.created_by AS by, a.quantity, a.reason AS text, NULL AS project_id
        FROM stock_adjustments a JOIN stock_purchases sp ON sp.id = a.purchase_id WHERE sp.material_item_id = $1
      UNION ALL
      SELECT 'aankoop', sp.created_at, sp.created_by, sp.quantity, concat_ws(' · ', s.name, sp.order_ref, sp.note), NULL
        FROM stock_purchases sp LEFT JOIN suppliers s ON s.id = sp.supplier_id WHERE sp.material_item_id = $1
      UNION ALL
      SELECT 'toewijzing', sa.created_at, sa.created_by, sa.quantity, d.customer, sa.project_id
        FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id
        LEFT JOIN projects p ON p.project_id = sa.project_id LEFT JOIN deals d ON d.deal_id = p.deal_id WHERE sp.material_item_id = $1
      ORDER BY at DESC LIMIT 200`, [itemId])).rows.map((r) => ({ ...r, quantity: Number(r.quantity) }));
  }

  async setMatch(materialItemId, b = {}) {
    const itemId = intId(materialItemId);
    const terms = String(b.matchTerms == null ? '' : b.matchTerms).split('\n').map((t) => t.trim().slice(0, 120)).filter(Boolean).slice(0, 30).join('\n') || null;
    const pid = b.clearProduct ? null : undefined;
    await this.pool.query(`UPDATE material_items SET match_terms = $2${pid === null ? ', tl_product_id = NULL' : ''} WHERE id = $1`, [itemId, terms]);
    return { ok: true };
  }

  /** Per deal: voorraadvoordeel = (kostprijs offerte − echte aankoopprijs) x aantal, voor de marge. */
  async gainsByDeal() {
    const rows = (await this.pool.query(`
      SELECT p.deal_id, sum((sa.quote_unit_cost - sp.unit_price) * sa.quantity) AS gain
        FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id JOIN projects p ON p.project_id = sa.project_id
       WHERE sa.quote_unit_cost IS NOT NULL AND sp.unit_price IS NOT NULL
       GROUP BY p.deal_id`)).rows;
    const out = new Map();
    for (const r of rows) out.set(r.deal_id, r2(r.gain));
    return out;
  }
}

module.exports = { StockService, quoteMaterialLines, matchItem, CONSUMED_SQL };
