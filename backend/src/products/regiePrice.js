/**
 * Regieprijs van materiaal: verkoopprijs + toeslag (standaard 10%, instelbaar bij de productgroepen).
 * In Teamleader staat enkel de projectprijs. Van een samengesteld artikel telt in regie enkel het materiaal:
 * de gewerkte uren worden bij regie al apart aangerekend.
 */
const DEFAULT_PCT = 10;
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** price = verkoopprijs, labour = werkuren die in die prijs zitten (pure functie, getest). */
function regiePrice(price, pct, labour = 0) {
  if (price == null || !Number.isFinite(Number(price))) return null;
  return r2(Math.max(0, Number(price) - (Number(labour) || 0)) * (1 + Number(pct) / 100));
}

async function getRegiePct(pool) {
  const v = (((await pool.query("SELECT value FROM settings WHERE key = 'samenstellingen'")).rows[0]) || {}).value || {};
  return v.regiePct != null && Number.isFinite(Number(v.regiePct)) ? Number(v.regiePct) : DEFAULT_PCT;
}

/** Werkuren (in euro) in de verkoopprijs van een samengesteld artikel, zoals ze laatst naar Teamleader ging; 0 voor gewone artikelen. */
async function labourIn(pool, productId, defaultRate) {
  const v = (await pool.query(`SELECT v.labour::float8 AS labour, v.hours::float8 AS hours, a.hourly_rate::float8 AS rate FROM assembly_versions v LEFT JOIN assemblies a ON a.id = v.assembly_id
    WHERE v.tl_product_id = $1 ORDER BY v.pushed_at DESC, v.id DESC LIMIT 1`, [productId])).rows[0];
  if (!v) return 0;
  return v.labour != null ? v.labour : v.hours > 0 ? r2(v.hours * (v.rate != null ? v.rate : await defaultRate())) : 0;
}

module.exports = { regiePrice, getRegiePct, labourIn, DEFAULT_PCT };
