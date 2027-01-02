/**
 * Inhoud van samengestelde artikelen op een offerte: welke onderdelen en hoeveel werkuren zitten er in zo'n lijn?
 * Telt de versie die in Teamleader stond toen de offerte laatst gewijzigd werd: een latere wijziging van de samenstelling
 * verandert niets aan een offerte die al gemaakt is.
 */
const productOf = (l) => (l && ((l.product && l.product.id) || l.product_id)) || null;

/** Map Teamleader-artikel -> { hours, items: [{ name, unit, quantity }] }. Leeg als er geen samenstelling op de offerte staat. */
async function assembliesOn(pool, quotation) {
  const ids = [...new Set(((quotation && quotation.grouped_lines) || []).flatMap((g) => g.line_items || []).map(productOf).filter(Boolean))]; const out = new Map();
  if (!ids.length) return out;
  try {
    const at = quotation.updated_at || quotation.created_at; const t = at ? new Date(at).getTime() : Infinity;
    for (const v of (await pool.query('SELECT tl_product_id, hours::float8 AS hours, items, pushed_at FROM assembly_versions WHERE tl_product_id = ANY($1) ORDER BY pushed_at, id', [ids])).rows) {
      if (Array.isArray(v.items) && (!out.has(v.tl_product_id) || new Date(v.pushed_at).getTime() <= t)) out.set(v.tl_product_id, { hours: Number(v.hours) || 0, items: v.items });
    }
  } catch (e) { console.warn('[samenstelling] inhoud niet gelezen:', e.message); }
  return out;
}

module.exports = { assembliesOn, productOf };
