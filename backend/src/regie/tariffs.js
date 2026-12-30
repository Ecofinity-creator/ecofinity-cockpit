/**
 * Regietarieven (excl. btw), één plek: Instellingen → Tarieven.
 * Bij elk nieuw regieproject worden ze op het project bewaard. Een latere wijziging verandert bestaande projecten niet.
 *  - rate: per uur werk bij de klant, per technieker, met een minimum van minHours uur per technieker per dag;
 *  - kmPrice: per km, heen en terug vanaf het magazijn, één keer per rit;
 *  - travelRate: per uur verplaatsing, per technieker.
 */
const KEY = 'regie_tarieven';
const DEFAULTS = { rate: 65, kmPrice: 1, travelRate: 30, minHours: 1 };
const LIMITS = { rate: 1000, kmPrice: 100, travelRate: 1000, minHours: 24 };
const LABELS = { rate: 'uurtarief', kmPrice: 'prijs per km', travelRate: 'uurtarief verplaatsing', minHours: 'minimum aantal uren' };
const fail = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round(n * 100) / 100;

/** Volledige set tarieven nakijken; base vult ontbrekende velden aan (pure functie, getest). */
function cleanTariffs(b, base = DEFAULTS) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    const raw = b && b[k] != null && b[k] !== '' ? String(b[k]).replace(/[€\s]/g, '').replace(',', '.') : null;
    const n = raw == null ? base[k] : Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > LIMITS[k] || (k === 'rate' && n === 0)) throw fail(400, `Geef een geldig ${LABELS[k]} in.`);
    out[k] = r2(n);
  }
  return out;
}

async function getTariffs(pool) {
  const v = ((await pool.query('SELECT value FROM settings WHERE key = $1', [KEY])).rows[0] || {}).value;
  try { return cleanTariffs(v || {}); } catch (e) { return { ...DEFAULTS }; }
}

async function saveTariffs(pool, b) {
  const next = cleanTariffs(b, await getTariffs(pool));
  await pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [KEY, JSON.stringify(next)]);
  return next;
}

const eur = (n) => `€ ${Number(n).toLocaleString('nl-BE', { minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2, maximumFractionDigits: 2 })}`;
/** Tekst voor de mail aan de klant (pure functie, getest). */
function tariffText(t) {
  const min = t.minHours > 0 ? `, met een minimum van ${String(t.minHours).replace('.', ',')} uur per technieker` : '';
  return ['Dit werk wordt uitgevoerd in regie, aan de volgende tarieven (alle bedragen zijn exclusief btw):', '',
    `- Werkuren bij u ter plaatse: ${eur(t.rate)} per uur per technieker${min}`,
    `- Verplaatsing: ${eur(t.kmPrice)} per km, heen en terug vanaf Michelbeke (Brakel)`,
    `- Verplaatsingstijd: ${eur(t.travelRate)} per uur per technieker, heen en terug`,
    '', 'Gebruikt materiaal wordt apart aangerekend.'].join('\n');
}

module.exports = { KEY, DEFAULTS, cleanTariffs, getTariffs, saveTariffs, tariffText };
