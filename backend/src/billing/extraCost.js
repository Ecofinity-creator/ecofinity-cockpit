/** Bijkomende kostprijs (cockpit) per deal; telt op bij de kostprijs uit de aanvaarde offerte. */

/** "1.234,56", "1234.56", "€ 1 234" -> getal; leeg -> 0; ongeldig -> null. */
function parseAmount(raw) {
  let s = String(raw == null ? '' : raw).replace(/[€\s\u00a0]/g, '');
  if (!s) return 0;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Math.round(Number(s) * 100) / 100;
  return n <= 1000000 ? n : null;
}

/** Som van offertekost en cockpitkost; null als geen van beide gekend is. */
function addCost(tl, extra) {
  if (tl == null && !extra) return tl == null ? null : tl;
  return Math.round((Number(tl || 0) + Number(extra || 0)) * 100) / 100;
}

async function getExtraCost(pool, dealId) {
  const r = (await pool.query('SELECT amount, note, updated_by, updated_at FROM deal_extra_cost WHERE deal_id = $1', [dealId])).rows[0];
  return r ? { amount: Number(r.amount), note: r.note, by: r.updated_by, at: r.updated_at } : null;
}

async function setExtraCost(pool, dealId, { amount, note, author }) {
  const known = (await pool.query('SELECT 1 FROM deals WHERE deal_id = $1', [dealId])).rows.length;
  if (!known) throw Object.assign(new Error('Deal niet gevonden.'), { status: 404 });
  if (!amount) { await pool.query('DELETE FROM deal_extra_cost WHERE deal_id = $1', [dealId]); return null; }
  await pool.query(
    `INSERT INTO deal_extra_cost (deal_id, amount, note, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (deal_id) DO UPDATE SET amount = EXCLUDED.amount, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [dealId, amount, note || null, author || null]);
  return getExtraCost(pool, dealId);
}

/** Kostprijs niet nodig (bv. enkel programmatie), of terug wel. */
async function setCostIgnored(pool, dealId, ignored, author) {
  if (!ignored) { await pool.query('DELETE FROM deal_no_cost WHERE deal_id = $1', [dealId]); return { ignored: false }; }
  const r = await pool.query(`INSERT INTO deal_no_cost (deal_id, author) SELECT deal_id, $2 FROM deals WHERE deal_id = $1
    ON CONFLICT (deal_id) DO UPDATE SET author = EXCLUDED.author RETURNING deal_id`, [dealId, author || null]);
  if (!r.rowCount) throw Object.assign(new Error('Deal niet gevonden.'), { status: 404 });
  return { ignored: true };
}

module.exports = { parseAmount, addCost, getExtraCost, setExtraCost, setCostIgnored };
