/**
 * Leverancier voorstellen voor materiaal zonder leverancier. Volgorde:
 *  1. hetzelfde of gelijkend materiaal uit de materiaallijst of uit vroegere bestellingen;
 *  2. zelfde soort materiaal (elektriciteit, sanitair, netwerk …): waar dat het vaakst gekocht wordt.
 * Bij gelijke stand telt de aankoopomzet uit Yuki (laatste 12 maanden). Geen aanwijzing = geen voorstel. Pure functies, getest.
 */
const SAME = [[/^(vijs|vijzen|schroe(f|ven))/, 'schroef'], [/^(lamp|led)/, 'lamp'], [/^(boch?t)/, 'bocht'], [/^(buis|buizen)/, 'buis'], [/^(kabel|snoer|draad)/, 'kabel'], [/^(zekering|automaat|differentieel)/, 'zekering'],
  [/^(beugel|klem)/, 'beugel'], [/^(koppeling|perskoppeling|fitting)/, 'koppeling'], [/^(batterij)/, 'batterij'], [/^(stopcontact)/, 'stopcontact'], [/^(schakelaar)/, 'schakelaar']];
const STOP = new Set(['voor', 'met', 'van', 'het', 'een', 'nodig', 'nieuw', 'nieuwe', 'stuk', 'stuks', 'wit', 'zwart', 'grijs', 'diam', 'diameter', 'systeem', 'multi', 'mutli', 'tool', 'doos', 'dozen', 'set', 'groot', 'klein', 'plat', 'lang', 'kort', 'materiaal', 'afwerkingen']);
const THEMES = [
  ['elektriciteit', /\b(lamp|led|spot|stopcontact|schakelaar|zekering|automaat|differentieel|xvb|vob|eg[ai]|wago|lasdo|kabel(goot|schoen|binder)|buizen? m\d|inbouwdo)/],
  ['sanitair', /\b(afvoer|alpex|koper|perskop|koppeling|kraan|sifon|boiler|expansie|fitting)/],
  ['ventilatie', /\b(ventilatie|spiro|flexi|rooster)/], ['netwerk', /\b(rj45|utp|cat ?\d|switch|router|access ?point|patch)/],
  ['airco', /\b(m[sx]z|puz|suz|koelleiding|airco)/], ['camera', /\bcamera/],
];
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = (s) => [...new Set((norm(s).match(/[a-z][a-z0-9]{2,}/g) || []).filter((w) => !STOP.has(w)).map((w) => (SAME.find(([re]) => re.test(w)) || [0, w.replace(/(en|s)$/, '')])[1]))];
const themeOf = (s) => (THEMES.find(([, re]) => re.test(norm(s))) || [null])[0];

const GENERIC = new Set(['the', 'nv', 'bv', 'bvba', 'sa', 'srl', 'gmbh', 'ltd', 'belgium', 'belgie', 'benelux', 'europe', 'group', 'energy', 'company', 'international', 'nederland', 'electric']);
/** Naam in Yuki en in de cockpit vergelijken: 'G.A.F.' = 'GAF', 'Rexel Belgium' = 'Rexel'. */
const nameKey = (s) => norm(s).replace(/\b([a-z])\.(?=[a-z]\b|\s|$)/g, '$1').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !GENERIC.has(w))[0] || norm(s).trim();

/** known: [{ name, supplierId }]; turnover: Map(supplierId -> bedrag); suppliers: Map(id -> naam). -> { supplierId, name, reason } of null */
function suggestSupplier(description, known, suppliers, turnover = new Map()) {
  const pool = known.filter((k) => k.supplierId && suppliers.has(k.supplierId));
  const best = (votes) => [...votes].sort((a, b) => b[1].score - a[1].score || (turnover.get(b[0]) || 0) - (turnover.get(a[0]) || 0))[0];
  const vote = (m, id, score, name) => { const v = m.get(id) || { score: 0, name }; v.score += score; m.set(id, v); };
  const w = words(description); const like = new Map();
  for (const k of pool) {
    if (norm(k.name) === norm(description)) { vote(like, k.supplierId, 10, k.name); continue; }
    const hit = words(k.name).filter((x) => w.includes(x)).length; if (hit) vote(like, k.supplierId, hit, k.name);
  }
  const a = best(like); if (a) return { supplierId: a[0], name: suppliers.get(a[0]), reason: `daar kochten jullie ook "${a[1].name}"` };
  const theme = themeOf(description); if (!theme) return null;
  const by = new Map(); for (const k of pool) if (themeOf(k.name) === theme) vote(by, k.supplierId, 1, k.name);
  const b = best(by); return b ? { supplierId: b[0], name: suppliers.get(b[0]), reason: `daar komt meer ${theme} vandaan, bv. "${b[1].name}"` } : null;
}

module.exports = { suggestSupplier, nameKey, themeOf };
