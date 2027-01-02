/**
 * Voorziene uren uit de aanvaarde offerte. Ecofinity zet arbeid in de sectie "Werk" als aantal uren x uurprijs
 * (bv. "Monteren stookplaats": 32 x € 55). Een lijn telt enkel mee als ze er echt uitziet als uren; anders wordt ze
 * gemeld en niet geraden (bv. "Keuring" 1 x € 150, of een vaste prijs voor de plaatsing). Pure functie, getest.
 */
const HOUR_UNIT = /^(u|uur|uren|h|hr|hrs|hour|hours|manuur|manuren|werkuur|werkuren)\.?$/i;
const WORK_SECTION = /^(werk(en|uren)?|arbeid(sloon)?|plaatsing|montage|uitvoering|uren|installatiewerk(en)?)\b/i;
const WORK_LINE = /^(werk(en|uren)?|arbeid(sloon)?|manuren)\b/i;
const NO_HOURS = /\b(keuring\w*|verplaatsing\w*|transport\w*|kilometers?|km|huur|verhuur|kraan|hoogtewerker|ladderlift|container|stort\w*|afvoer|onderhoud|documentatie|opmerking\w*|korting|premie)\b/i;
const RATE = { min: 30, max: 110 }; // € per uur, excl. btw
const { productOf } = require('../products/assemblyContent');
const plain = (t) => String(t || '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();

/** { hours: number|null, unclear: string[] }; null = geen werklijnen met uren op de offerte. */
/** assemblies: inhoud van samengestelde artikelen (assembliesOn); hun werkuren zitten in de prijs van het artikel. */
function plannedHours(quotation, assemblies = new Map()) {
  let hours = 0; let found = false; const unclear = [];
  for (const g of (quotation && quotation.grouped_lines) || []) {
    const section = WORK_SECTION.test(plain(g.section && g.section.title));
    for (const l of g.line_items || []) {
      const name = plain(l.description); const q = Number(l.quantity); const unit = plain(l.unit && l.unit.name);
      const set = assemblies.get(productOf(l));
      if (set) { if (q > 0 && set.hours > 0) { hours += q * set.hours; found = true; } continue; }
      const byUnit = HOUR_UNIT.test(unit);
      if (!(q > 0) || !(section || byUnit || WORK_LINE.test(name)) || NO_HOURS.test(name)) continue;
      const price = l.unit_price && l.unit_price.amount != null ? Number(l.unit_price.amount) : null;
      if (byUnit || (price >= RATE.min && price <= RATE.max)) { hours += q; found = true; }
      else if (price > RATE.max) unclear.push(`${name.slice(0, 60)} (${q} x € ${price})`);
    }
  }
  return { hours: found ? Math.round(hours * 100) / 100 : null, unclear: unclear.slice(0, 5) };
}
module.exports = { plannedHours };
