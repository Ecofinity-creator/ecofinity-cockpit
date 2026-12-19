/**
 * Gebruikersniveaus:
 *  - admin      (Beheerder): alles, ook gebruikers beheren en de technische /admin-diagnose;
 *  - supervisor (Supervisor): alles behalve gebruikers beheren;
 *  - user       (Gebruiker): geen financiële gegevens (bedragen, kost, marge, facturen, Financieel-scherm).
 *
 * Zonder aangemelde gebruiker (overgangsfase vóór de eerste beheerder) gelden geen beperkingen.
 */
const ROLES = ['admin', 'supervisor', 'user'];
const canSeeFinance = (user) => !user || user.role === 'admin' || user.role === 'supervisor';

// Sleutels met bedragen die nooit naar een gewone gebruiker gaan, waar ze ook in een antwoord staan.
const FINANCE_KEYS = new Set([
  'financials', 'estimatedValue', 'estimated_value', 'wonValue', 'totalValue', 'totalExcl', 'total',
  'purchasePrice', 'purchase_price', 'quoteCost', 'extraCost', 'margin', 'marginPct', 'amount_excl', 'taxes', 'lines',
  'existingInvoices', 'invoices', 'unit_price', 'budget', 'actuals', 'price',
  'stockValue', 'freeValue', 'reservedValue', 'quote_unit_cost', 'stockGain', 'credit_amount',
]);

function stripFinance(value, depth = 0) {
  if (depth > 12 || value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripFinance(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FINANCE_KEYS.has(k)) continue;
    out[k] = stripFinance(v, depth + 1);
  }
  return out;
}

/** Middleware: haalt bedragen uit elk JSON-antwoord voor een gewone gebruiker. */
function financeFilter(req, res, next) {
  if (canSeeFinance(req.user)) return next();
  const orig = res.json.bind(res);
  res.json = (body) => orig(stripFinance(body));
  next();
}

/** Middleware: route enkel voor supervisor/beheerder. */
function requireFinance(req, res, next) {
  if (canSeeFinance(req.user)) return next();
  return res.status(403).json({ error: 'Geen toegang tot financiële gegevens.' });
}

module.exports = { ROLES, canSeeFinance, stripFinance, financeFilter, requireFinance };
