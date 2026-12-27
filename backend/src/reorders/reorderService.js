/**
 * Verbruiksmateriaal bijbestellen. Een medewerker meldt (app of cockpit) dat hij het laatste uit het
 * rek nam; de aanvraag komt op de lijst "Te bestellen". De leverancier volgt uit de materiaallijst
 * (leverancier, anders groothandel). Is er geen, dan krijgt kantoor een melding en kiest het er een
 * — eventueel meteen gekoppeld aan het materiaal, zodat het de volgende keer vanzelf gaat.
 */
const { suggestSupplier, nameKey } = require('./suggestSupplier');

const OPEN = ['te_bestellen', 'besteld'];
const STATUS = ['te_bestellen', 'besteld', 'ontvangen', 'geannuleerd'];

const fail = (status, message) => Object.assign(new Error(message), { status });
const txt = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
const intOrNull = (v) => (v === '' || v == null ? null : (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : NaN));

/** Velden voor de lijst: aanvraag + materiaal + "effectieve" leverancier (keuze kantoor > leverancier > groothandel). */
/** 'YYYY-MM-DD' -> datum; leeg -> null; iets anders -> fout. */
function dateOrNull(v) {
  if (v == null || v === '') return null;
  const d = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw fail(400, 'Ongeldige datum.');
  return d;
}
const SELECT = `
  SELECT r.*, to_char(r.expected_date, 'YYYY-MM-DD') AS expected, m.name AS material_name, m.grp AS material_group, m.url AS material_url, m.lead_time,
         COALESCE(r.supplier_id, m.supplier_id, m.wholesaler_id) AS eff_supplier_id,
         CASE WHEN r.supplier_id IS NOT NULL THEN 'gekozen' WHEN m.supplier_id IS NOT NULL THEN 'leverancier'
              WHEN m.wholesaler_id IS NOT NULL THEN 'groothandel' ELSE NULL END AS supplier_source,
         CASE WHEN r.supplier_id IS NOT NULL THEN CASE WHEN r.supplier_id = m.wholesaler_id THEN m.wholesaler_ref WHEN r.supplier_id = m.supplier_id THEN m.supplier_ref END
              WHEN m.supplier_id IS NOT NULL THEN m.supplier_ref ELSE m.wholesaler_ref END AS supplier_ref,
         s.name AS supplier_name, s.kind AS supplier_kind, s.webshop_url AS supplier_webshop, s.email AS supplier_email,
         s.phone AS supplier_phone, s.customer_number AS supplier_customer_number, s.icon AS supplier_icon, s.reminder_email AS supplier_reminder_email,
         (SELECT count(*)::int FROM photos p WHERE p.kind = 'bestelling' AND p.entity_id = r.id) AS photo_count
    FROM reorder_requests r
    LEFT JOIN material_items m ON m.id = r.material_item_id
    LEFT JOIN suppliers s ON s.id = COALESCE(r.supplier_id, m.supplier_id, m.wholesaler_id)`;

class ReorderService {
  constructor({ pool }) { this.pool = pool; }

  async list({ all = false, q = null } = {}) {
    const vals = []; const where = [];
    if (!all) where.push(`r.status IN ('te_bestellen','besteld')`);
    const term = txt(q, 80);
    if (term) {
      vals.push(`%${term.toLowerCase()}%`);
      where.push(`(lower(r.description) LIKE $1 OR lower(coalesce(m.name,'')) LIKE $1 OR lower(coalesce(s.name,'')) LIKE $1 OR lower(coalesce(r.order_ref,'')) LIKE $1)`);
    }
    const rows = (await this.pool.query(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE r.status WHEN 'te_bestellen' THEN 0 WHEN 'besteld' THEN 1 ELSE 2 END, r.requested_at ASC LIMIT 500`, vals)).rows;
    return this._suggest(rows).catch((e) => { console.warn('[bestellen] leverancier voorstellen mislukt:', e.message); return rows; });
  }

  /** Aankopen (rekening 60) per naam in de boekhouding, laatste 12 maanden. */
  async _purchases() {
    return (await this.pool.query(`SELECT contact, sum(amount)::float8 AS amount FROM yuki_purchase_months
      WHERE entity = 'main' AND grp = '60' AND contact <> '' AND month > (now() - interval '12 months') GROUP BY contact HAVING sum(amount) > 0 ORDER BY 2 DESC`)).rows;
  }

  /** Voorstel bij te bestellen materiaal zonder leverancier; enkel een voorstel, kantoor bevestigt. */
  async _suggest(rows) {
    const todo = rows.filter((r) => r.status === 'te_bestellen' && !r.eff_supplier_id); if (!todo.length) return rows;
    const suppliers = new Map((await this.pool.query('SELECT id, name FROM suppliers')).rows.map((s) => [s.id, s.name]));
    const known = (await this.pool.query(`SELECT name, COALESCE(wholesaler_id, supplier_id) AS "supplierId" FROM material_items WHERE COALESCE(wholesaler_id, supplier_id) IS NOT NULL
      UNION ALL SELECT description, supplier_id FROM reorder_requests WHERE supplier_id IS NOT NULL AND status IN ('besteld','ontvangen')`)).rows;
    const keys = new Map([...suppliers].map(([id, name]) => [nameKey(name), id])); const turnover = new Map();
    for (const p of await this._purchases()) { const id = keys.get(nameKey(p.contact)); if (id) turnover.set(id, (turnover.get(id) || 0) + p.amount); }
    return rows.map((r) => (todo.includes(r) ? { ...r, suggestion: suggestSupplier(r.material_name || r.description, known, suppliers, turnover) } : r));
  }

  /** Leveranciers uit de boekhouding die nog niet in de cockpit staan; enkel namen, grootste eerst (geen bedragen). */
  async knownFromBooks() {
    const have = new Set((await this.pool.query('SELECT name FROM suppliers')).rows.map((s) => nameKey(s.name)));
    return (await this._purchases()).filter((p) => !have.has(nameKey(p.contact))).slice(0, 60).map((p) => p.contact);
  }

  async get(id) {
    const n = intOrNull(id);
    if (!n) throw fail(400, 'Ongeldig ID.');
    const r = (await this.pool.query(`${SELECT} WHERE r.id = $1`, [n])).rows[0];
    if (!r) throw fail(404, 'Bestelaanvraag niet gevonden.');
    return r;
  }

  /**
   * Nieuwe melding. Staat hetzelfde materiaal al open (te bestellen of besteld), dan geen tweede aanvraag:
   * de bestaande komt terug met duplicate: true (de app voegt de foto daar toe).
   */
  async create(b = {}, author) {
    const itemId = intOrNull(b.materialItemId);
    if (Number.isNaN(itemId)) throw fail(400, 'Ongeldig materiaal.');
    let description = txt(b.description, 300);
    if (itemId) {
      const m = (await this.pool.query('SELECT id, name FROM material_items WHERE id = $1', [itemId])).rows[0];
      if (!m) throw fail(400, 'Dit materiaal staat niet (meer) in de lijst.');
      description = description || m.name;
      const open = (await this.pool.query(`SELECT id FROM reorder_requests WHERE material_item_id = $1 AND status IN ('te_bestellen','besteld') ORDER BY id LIMIT 1`, [itemId])).rows[0];
      if (open) return { ...(await this.get(open.id)), duplicate: true };
    } else {
      if (!description) throw fail(400, 'Welk materiaal is op?');
      const open = (await this.pool.query(
        `SELECT id FROM reorder_requests WHERE material_item_id IS NULL AND status IN ('te_bestellen','besteld') AND lower(description) = lower($1) ORDER BY id LIMIT 1`, [description])).rows[0];
      if (open) return { ...(await this.get(open.id)), duplicate: true };
    }
    const r = await this.pool.query(
      `INSERT INTO reorder_requests (material_item_id, description, quantity, note, requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [itemId, description, txt(b.quantity, 60), txt(b.note, 500), author || null]);
    return this.get(r.rows[0].id);
  }

  /** Leverancier van een materiaal in de lijst zetten (leverancier/fabrikant -> supplier_id, groothandel -> wholesaler_id). */
  async _linkSupplierToItem(itemId, supplierId, author) {
    const s = (await this.pool.query('SELECT kind FROM suppliers WHERE id = $1', [supplierId])).rows[0];
    if (!s) return;
    const col = s.kind === 'groothandel' ? 'wholesaler_id' : 'supplier_id';
    await this.pool.query(`UPDATE material_items SET ${col} = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [itemId, supplierId, author || null]);
  }

  async update(id, b = {}, author) {
    const cur = await this.get(id);
    const sets = []; const vals = [cur.id];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if ('description' in b) { const d = txt(b.description, 300); if (!d) throw fail(400, 'Omschrijving ontbreekt.'); set('description', d); }
    if ('quantity' in b) set('quantity', txt(b.quantity, 60));
    if ('note' in b) set('note', txt(b.note, 500));
    if ('orderRef' in b) set('order_ref', txt(b.orderRef, 120));
    if ('expectedDate' in b) {
      const d = dateOrNull(b.expectedDate);
      set('expected_date', d);
      // nieuwe leverdatum: rappels opnieuw vanaf nul
      if (d !== (cur.expected || null)) sets.push('reminder_count = 0', 'last_reminder_at = NULL');
    }
    if ('supplierId' in b) {
      const sid = intOrNull(b.supplierId);
      if (Number.isNaN(sid)) throw fail(400, 'Ongeldige leverancier.');
      if (sid && !(await this.pool.query('SELECT 1 FROM suppliers WHERE id = $1', [sid])).rows.length) throw fail(400, 'Onbekende leverancier.');
      if (Number(sid) !== Number(cur.eff_supplier_id) && !sets.some((x) => x.startsWith('reminder_count'))) sets.push('reminder_count = 0', 'last_reminder_at = NULL');
      if (sid && b.linkToMaterial && cur.material_item_id) {
        await this._linkSupplierToItem(cur.material_item_id, sid, author);
        set('supplier_id', null); // volgt voortaan uit de materiaallijst
      } else set('supplier_id', sid);
    }
    const action = b.action || null;
    if (action === 'ordered') {
      if (cur.status !== 'te_bestellen') throw fail(400, 'Deze aanvraag is al besteld of afgesloten.');
      set('status', 'besteld'); set('ordered_by', author || null); sets.push('ordered_at = now()');
    } else if (action === 'received') {
      if (!OPEN.includes(cur.status)) throw fail(400, 'Deze aanvraag is al afgesloten.');
      set('status', 'ontvangen'); set('received_by', author || null); sets.push('received_at = now()');
      if (!cur.ordered_at) { set('ordered_by', author || null); sets.push('ordered_at = now()'); }
    } else if (action === 'cancel') {
      if (!OPEN.includes(cur.status)) throw fail(400, 'Deze aanvraag is al afgesloten.');
      set('status', 'geannuleerd'); set('cancelled_by', author || null); sets.push('cancelled_at = now()');
      if (b.reason) set('note', [cur.note, `Geannuleerd: ${txt(b.reason, 200)}`].filter(Boolean).join(' · '));
    } else if (action === 'reopen') {
      set('status', 'te_bestellen');
      sets.push('ordered_at = NULL', 'ordered_by = NULL', 'received_at = NULL', 'received_by = NULL', 'cancelled_at = NULL', 'cancelled_by = NULL');
    } else if (action) throw fail(400, 'Onbekende actie.');
    if (!sets.length) return cur;
    sets.push('updated_at = now()');
    await this.pool.query(`UPDATE reorder_requests SET ${sets.join(', ')} WHERE id = $1`, vals);
    return this.get(cur.id);
  }

  /**
   * Artikelnummer bij de leverancier van deze aanvraag invullen. Wordt bewaard bij het materiaal
   * (leverancier -> supplier_ref, groothandel -> wholesaler_ref), zodat het de volgende keer klaarstaat.
   */
  async setRef(id, ref, author) {
    const cur = await this.get(id);
    if (!cur.material_item_id) throw fail(400, 'Neem dit materiaal eerst op in de materiaallijst.');
    if (!cur.eff_supplier_id) throw fail(400, 'Kies eerst een leverancier.');
    const m = (await this.pool.query('SELECT supplier_id, wholesaler_id FROM material_items WHERE id = $1', [cur.material_item_id])).rows[0];
    let col;
    if (Number(cur.eff_supplier_id) === Number(m.wholesaler_id)) col = 'wholesaler_ref';
    else if (Number(cur.eff_supplier_id) === Number(m.supplier_id)) col = 'supplier_ref';
    else {
      // leverancier enkel bij deze aanvraag gekozen: koppel hem nu ook aan het materiaal, met het artikelnummer erbij
      await this._linkSupplierToItem(cur.material_item_id, cur.eff_supplier_id, author);
      col = cur.supplier_kind === 'groothandel' ? 'wholesaler_ref' : 'supplier_ref';
      // de keuze van kantoor (reorder_requests.supplier_id) blijft staan: die gaat voor op de materiaallijst
    }
    await this.pool.query(`UPDATE material_items SET ${col} = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [cur.material_item_id, txt(ref, 60), author || null]);
    return this.get(cur.id);
  }

  /** Alles van één bestelling (bv. bij één leverancier) in één keer op "besteld". */
  async orderMany(ids, orderRef, author, expectedDate = null) {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    if (!list.length) throw fail(400, 'Niets gekozen.');
    const r = await this.pool.query(
      `UPDATE reorder_requests SET status = 'besteld', ordered_at = now(), ordered_by = $2, order_ref = COALESCE($3, order_ref),
         expected_date = COALESCE($4::date, expected_date), updated_at = now()
       WHERE id = ANY($1::int[]) AND status = 'te_bestellen' RETURNING id`, [list, author || null, txt(orderRef, 120), dateOrNull(expectedDate)]);
    return { updated: r.rows.length };
  }

  /** Vrij gemeld materiaal opnemen in de materiaallijst (met leverancier) en de aanvraag eraan koppelen. */
  async addToMaterials(id, b = {}, author) {
    const cur = await this.get(id);
    if (cur.material_item_id) throw fail(400, 'Deze aanvraag hangt al aan een materiaal uit de lijst.');
    const name = txt(b.name, 200) || cur.description;
    const sid = intOrNull(b.supplierId != null ? b.supplierId : cur.supplier_id);
    if (Number.isNaN(sid)) throw fail(400, 'Ongeldige leverancier.');
    let supplierCol = null;
    if (sid) {
      const s = (await this.pool.query('SELECT kind FROM suppliers WHERE id = $1', [sid])).rows[0];
      if (!s) throw fail(400, 'Onbekende leverancier.');
      supplierCol = s.kind === 'groothandel' ? 'wholesaler_id' : 'supplier_id';
    }
    const ins = await this.pool.query(
      `INSERT INTO material_items (grp, name, supplier_id, wholesaler_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [txt(b.grp, 60) || 'Verbruiksmateriaal', name, supplierCol === 'supplier_id' ? sid : null, supplierCol === 'wholesaler_id' ? sid : null, author || null]);
    await this.pool.query('UPDATE reorder_requests SET material_item_id = $2, supplier_id = NULL, updated_at = now() WHERE id = $1', [cur.id, ins.rows[0].id]);
    return this.get(cur.id);
  }

  async counts() {
    const r = (await this.pool.query(`
      SELECT count(*) FILTER (WHERE r.status = 'te_bestellen')::int AS te_bestellen,
             count(*) FILTER (WHERE r.status = 'te_bestellen' AND COALESCE(r.supplier_id, m.supplier_id, m.wholesaler_id) IS NULL)::int AS zonder_leverancier,
             count(*) FILTER (WHERE r.status = 'besteld')::int AS besteld
        FROM reorder_requests r LEFT JOIN material_items m ON m.id = r.material_item_id`)).rows[0];
    return r;
  }
}

module.exports = { ReorderService, STATUS };
