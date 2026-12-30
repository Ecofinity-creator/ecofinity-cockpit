/**
 * Materiaal achteraan op een bestaande conceptfactuur zetten, in een eigen blok "Materiaal" (nooit tussen de werkuren).
 * Teamleader vervangt de lijnen in hun geheel: alles wat er staat gaat ongewijzigd terug, de nieuwe lijnen komen erachter.
 * De oude toestand blijft bewaard en daarna wordt opnieuw opgehaald en vergeleken. Zonder prijs = 0: aan te vullen in Teamleader.
 */
const { fingerprint, unsafe, withCategory } = require('./ledgerFixService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const SECTION = 'Materiaal';
const UNITS = { m: /^(m|meter|meters|lopende meter|lm|mètres?)$/i, stuk: /^(st|st\.|stuks?|pc|pcs|pièces?)$/i };
const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
const linesOf = (inv) => (inv.grouped_lines || []).flatMap((g) => g.line_items || []);
const groupsOf = (inv) => JSON.parse(fingerprint(inv)).groups;

function cleanLines(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length || list.length > 60) throw fail(400, 'Geef 1 tot 60 materiaallijnen.');
  const out = list.map((l) => {
    const description = String((l && l.description) || '').trim().replace(/\s+/g, ' '); const quantity = Number(l && l.quantity); const price = l && l.price != null ? Number(l.price) : 0;
    if (!description || description.length > 300) throw fail(400, 'Elke lijn heeft een omschrijving nodig.');
    if (!(quantity > 0 && quantity < 100000)) throw fail(400, `Ongeldig aantal bij "${description}".`);
    if (!(price >= 0 && price < 1e6)) throw fail(400, `Ongeldige prijs bij "${description}".`);
    if (l.unit != null && !UNITS[l.unit]) throw fail(400, `Onbekende eenheid bij "${description}".`);
    return { description, quantity, price, unit: l.unit || null };
  });
  if (new Set(out.map((l) => norm(l.description))).size !== out.length) throw fail(400, 'Dezelfde lijn staat er twee keer in.');
  return out;
}

class DraftMaterial {
  constructor({ client, pool, billing }) { Object.assign(this, { client, pool, billing }); this._busy = new Set(); }

  async _info(id) {
    let inv; try { inv = (await this.client.call('invoices.info', { id })).data; } catch (e) { throw e.status === 404 ? fail(404, 'Deze factuur bestaat niet meer in Teamleader.') : e; }
    if (!inv) throw fail(404, 'Deze factuur bestaat niet meer in Teamleader.'); return inv;
  }

  /** De lijnen zoals ze nu in Teamleader staan (enkel lezen, ook van geboekte facturen). */
  async lines(id) { return this._view(await this._info(id)); }

  _view(inv) {
    const money = (m) => (m && m.amount != null ? Number(m.amount) : null); const t = inv.total || {};
    return { id: inv.id, number: inv.invoice_number || null, date: inv.invoice_date || null, status: inv.status, customer: (inv.invoicee && inv.invoicee.name) || null,
      totalExcl: money(t.tax_exclusive), totalIncl: money(t.tax_inclusive), url: inv.web_url || null,
      groups: (inv.grouped_lines || []).map((g) => ({ title: (g.section && g.section.title) || null, lines: (g.line_items || []).map((l) => ({ description: l.description, extended: l.extended_description || null, quantity: Number(l.quantity), price: money(l.unit_price), taxId: (l.tax && l.tax.id) || null })) })) };
  }

  async add(id, input, author = null) {
    const lines = cleanLines(input);
    if (this._busy.has(id)) throw fail(409, 'Dit concept wordt net aangepast.'); this._busy.add(id);
    try {
      const before = await this._info(id);
      if (before.status !== 'draft') throw fail(409, 'Deze factuur is geboekt en is geen concept meer.');
      const why = unsafe(before); if (why) throw fail(409, `Niet automatisch aangepast: ${why}.`);
      const have = new Set(linesOf(before).map((l) => norm(l.description))); const double = lines.filter((l) => have.has(norm(l.description)));
      if (double.length) throw fail(409, `Staat al op het concept: ${double.map((l) => l.description).join(', ')}.`);
      // zelfde btw als de rest van het concept, ook als dat in Teamleader aangepast is
      const taxes = [...new Set(linesOf(before).map((l) => l.tax.id))]; if (taxes.length !== 1) throw fail(409, 'Op dit concept staan geen of verschillende btw-tarieven. Voeg het materiaal toe in Teamleader.');
      const cat = await this.billing._ledgerCategoryId(before.department && before.department.id); if (!cat) throw fail(409, 'Geen productcategorie met grootboekrekening gevonden in Teamleader.');
      const units = await this.billing._cached('units', async () => ((await this.client.call('unitsOfMeasure.list', {})) || {}).data || []).catch(() => []);
      const unitId = (u) => { const x = u && units.find((y) => UNITS[u].test(String(y.name || '').trim())); return x ? x.id : null; };
      const extra = { section: { title: SECTION }, line_items: lines.map((l) => ({ quantity: l.quantity, description: l.unit === 'm' && !unitId('m') ? `${l.description} (meter)` : l.description,
        ...(unitId(l.unit) ? { unit_of_measure_id: unitId(l.unit) } : {}), unit_price: { amount: l.price, tax: 'excluding' }, tax_rate_id: taxes[0], product_category_id: cat })) };
      const row = (await this.pool.query('INSERT INTO invoice_material_adds (invoice_id, before, lines, author) VALUES ($1,$2,$3,$4) RETURNING id', [id, JSON.stringify(before), JSON.stringify(lines), author])).rows[0];
      const done = (ok, error) => this.pool.query('UPDATE invoice_material_adds SET ok = $2, error = $3 WHERE id = $1', [row.id, ok, error ? String(error).slice(0, 500) : null]);
      try { await this.client.call('invoices.update', { id, grouped_lines: [...withCategory(before, cat), extra] }); } catch (e) { await done(false, e.message); throw fail(e.status && e.status < 500 ? 409 : 502, `Teamleader weigert de aanpassing: ${e.message}`); }
      const after = await this._info(id).catch(() => null); const a = after ? groupsOf(after) : []; const b = groupsOf(before);
      const problem = !after ? 'kon niet opnieuw nagekeken worden' : JSON.stringify(a.slice(0, b.length)) !== JSON.stringify(b) ? 'er wijzigde ook iets aan de bestaande lijnen'
        : a.length !== b.length + 1 || a[b.length][0] !== SECTION || a[b.length][1].length !== lines.length ? 'het materiaal staat er niet volledig op' : null;
      await done(!problem, problem); if (problem) throw fail(409, `Concept aangepast, maar ${problem}. Kijk het na in Teamleader.`);
      console.log(`[facturatie] ${lines.length} materiaallijn(en) op concept ${id} (${author || 'onbekend'})`);
      return this._view(after);
    } finally { this._busy.delete(id); }
  }
}

module.exports = { DraftMaterial, cleanLines };
