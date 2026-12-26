/**
 * Bedrijfsprofiel: de cijfers van de onderneming op één pagina (naslagwerk voor presentaties, bank, accountant).
 *  - boekhouding (Yuki): resultaat over drie jaar, balans, schulden, vaste activa, loonkost, marketing;
 *  - verkoop (gewonnen deals): nieuwe en terugkerende klanten, gemiddelde verkoop, per activiteit;
 *  - eigen antwoorden (team, positionering, doelen …) bewaard in settings 'company_profile'.
 * Enkel voor beheerders: er staan lonen en resultaten in.
 */
const { YukiService, pnl, balanceRatios, sumPrefix } = require('../yuki/yukiService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const RETURN_DAYS = 30; // bestelling meer dan 30 dagen na de eerste = terugkerende klant

const FIXED = { 20: 'Oprichtingskosten', 21: 'Immateriële vaste activa', 22: 'Terreinen en gebouwen', 23: 'Installaties, machines en gereedschap', 24: 'Meubilair en voertuigen', 25: 'Leasing', 26: 'Overige materiële vaste activa', 27: 'Activa in aanbouw', 28: 'Financiële vaste activa' };
const DEBTS = { 17: 'Leningen op meer dan 1 jaar', 42: 'Leningen: deel dat dit jaar vervalt', 43: 'Financiële schulden op korte termijn', 44: 'Leveranciers', 45: 'Belastingen, lonen en sociale lasten', 46: 'Ontvangen voorschotten', 47: 'Schulden uit resultaatverwerking', 48: 'Overige schulden (o.a. rekening-courant)' };
const MARKETING = /reclame|publici|market|advert|sponsor|beurs|beurzen|drukwerk|website|promotie|relatiegeschenk/i;
const DIRECTOR = /bestuurder|zaakvoerder|bezoldiging|management/i;

const ACTIVITIES = [
  ['Laadpunten', /laadp|laadkabel|laadstation|easee/i], ['Warmtepompboilers', /warmt\S*p\S*boiler/i], ['Warmtepompen en airco', /warmtep|wamrtep|airco|geotherm|lucht\s*[-/]?\s*(lucht|water)|koeling/i],
  ['Zonnepanelen en batterij samen', /(?=.*(zonnepan|\bpv\b))(?=.*batt?t?erij)/i], ['Batterijen', /batt?t?erij/i], ['Zonnepanelen', /zonnepan|omvormer|\bpv\b/i], ['Elektriciteit', /elektric|400\s*v|verlicht|keuring|zekering|bekabel/i],
  ['Ventilatie, sanitair en verwarming', /ventilat|sanit|boiler|verwarm|radiator|water/i]];
const activityOf = (t) => (ACTIVITIES.find(([, re]) => re.test(String(t || ''))) || ['Overige'])[0];

/** Verkoopcijfers van een jaar uit alle gewonnen deals ooit (pure functie, getest). */
function salesOf(deals, year, today) {
  const key = (d) => String(d.customer || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const first = new Map();
  for (const d of deals) { const k = key(d); if (k && (!first.has(k) || d.date < first.get(k))) first.set(k, d.date); }
  const inYear = deals.filter((d) => d.date.startsWith(`${year}-`));
  const end = `${year}-12-31` < today ? `${year}-12-31` : today;
  const dayNr = (s) => Math.round(Date.parse(`${s}T12:00:00Z`) / 864e5);
  const months = Math.max(1 / 30, (dayNr(end) - dayNr(`${year}-01-01`) + 1) / (dayNr(`${year}-12-31`) - dayNr(`${year}-01-01`) + 1) * 12);
  const blank = () => ({ orders: 0, value: 0, customers: new Set() });
  const nw = blank(); const back = blank(); const act = new Map(); const perCustomer = new Map(); let known = 0;
  const byMonth = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, newCustomers: new Set(), returning: new Set(), value: 0, orders: 0 }));
  for (const d of inYear) {
    const k = key(d) || `?${d.id}`; const v = d.value == null ? 0 : Number(d.value); if (d.value != null) known += 1;
    const returning = first.has(k) && dayNr(d.date) - dayNr(first.get(k)) > RETURN_DAYS;
    const t = returning ? back : nw; t.orders += 1; t.value += v; t.customers.add(k);
    const m = byMonth[Number(d.date.slice(5, 7)) - 1]; m[returning ? 'returning' : 'newCustomers'].add(k); m.value += v; m.orders += 1;
    const a = activityOf(d.title); const x = act.get(a) || { name: a, orders: 0, value: 0 }; x.orders += 1; x.value += v; act.set(a, x);
    perCustomer.set(k, (perCustomer.get(k) || 0) + v);
  }
  const total = nw.value + back.value; const avg = (n) => round2(n / months);
  const top = [...perCustomer.values()].sort((a, b) => b - a);
  // klanten per maand: in elke maand apart geteld, een vaste klant telt dus in elke maand dat hij bestelt
  const custPerMonth = (f) => avg(byMonth.reduce((s, m) => s + m[f].size, 0));
  return {
    year, orders: inYear.length, value: round2(total), valueKnown: known, customers: perCustomer.size, months: round2(months),
    avgOrder: known ? round2(total / known) : null, avgCustomer: perCustomer.size ? round2(total / perCustomer.size) : null,
    fresh: { customers: nw.customers.size, orders: nw.orders, value: round2(nw.value), customersPerMonth: custPerMonth('newCustomers'), valuePerMonth: avg(nw.value) },
    returning: { customers: back.customers.size, orders: back.orders, value: round2(back.value), customersPerMonth: custPerMonth('returning'), valuePerMonth: avg(back.value) },
    top5Pct: total > 0 ? Math.round(top.slice(0, 5).reduce((a, b) => a + b, 0) / total * 1000) / 10 : null,
    activities: [...act.values()].map((a) => ({ ...a, value: round2(a.value), pct: total > 0 ? Math.round(a.value / total * 1000) / 10 : null })).sort((a, b) => b.value - a.value),
    byMonth: byMonth.map((m) => ({ month: m.month, orders: m.orders, value: round2(m.value), fresh: m.newCustomers.size, returning: m.returning.size })),
  };
}

const group = (acc, names, sign) => Object.entries(names).map(([p, name]) => ({ code: p, name, amount: round2(sign * sumPrefix(acc, [p])) })).filter((x) => Math.abs(x.amount) >= 1);

const GROUP_FIELDS = ['revenue', 'gross', 'ebitda', 'net', 'cash', 'debt', 'equity', 'assets', 'tantiemes', 'dividends', 'participation', 'interco'];
/** Tweede vennootschap: per jaar enkel gekende velden, en enkel getallen. */
function cleanGroup(g) {
  const years = {};
  for (const [y, v] of Object.entries((g && g.years) || {}).slice(0, 12)) {
    if (!/^20\d\d$/.test(y) || !v || typeof v !== 'object') continue;
    const row = {};
    for (const k of GROUP_FIELDS) if (v[k] !== '' && v[k] != null && Number.isFinite(Number(v[k])) && Math.abs(Number(v[k])) < 1e10) row[k] = Number(v[k]);
    row.tantiemesAsCost = v.tantiemesAsCost === true;
    if (Object.keys(row).length > 1) years[y] = row;
  }
  return { name: String((g && g.name) || '').trim().slice(0, 80), years };
}

class CompanyProfileService {
  constructor({ pool, yuki }) { this.pool = pool; this.yuki = yuki; }

  /** Saldi op enkele datums: bewaarde stand, of nu ophalen. */
  async _balances(dates) {
    const have = await this.yuki.cached(dates);
    const today = FMT.format(new Date());
    for (const d of dates) {
      const row = have.get(d); const age = row ? (Date.now() - new Date(row.fetched_at).getTime()) / 36e5 : Infinity;
      if (age < YukiService.maxAgeHours(d, today)) continue;
      try {
        const accounts = await this.yuki.client.balances(d); // eslint-disable-line no-await-in-loop
        await this.pool.query('INSERT INTO yuki_balances (as_of, accounts, fetched_at) VALUES ($1, $2, now()) ON CONFLICT (as_of) DO UPDATE SET accounts = EXCLUDED.accounts, fetched_at = now()', [d, JSON.stringify(accounts)]); // eslint-disable-line no-await-in-loop
        have.set(d, { accounts });
      } catch (e) { if (!row) throw fail(502, `Yuki: ${e.message}`); } // verouderde stand is beter dan niets
    }
    return have;
  }

  async books(year) {
    const today = FMT.format(new Date()); const end = `${year}-12-31` < today ? `${year}-12-31` : today;
    const b = await this._balances([...new Set([`${year - 1}-12-31`, `${year}-01-01`, end])]);
    const prev = b.get(`${year - 1}-12-31`).accounts; const jan1 = b.get(`${year}-01-01`).accounts; const acc = b.get(end).accounts;
    const rev = (a) => Math.abs(sumPrefix(a, ['70']));
    const resets = rev(prev) === 0 || rev(jan1) < 0.2 * rev(prev); // begint de resultatenrekening op 1 januari bij nul?
    const before = new Map(resets ? [] : prev.map((a) => [a.code, a.amount]));
    const own = acc.map((a) => (/^[67]/.test(a.code) ? { ...a, amount: a.amount - (before.get(a.code) || 0) } : a));
    const p = pnl(own); if (!p.revenue) return { year, asOf: end, empty: true };
    const days = Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${year}-01-01T12:00:00Z`)) / 864e5) + 1;
    const list = (re, prefixes) => own.filter((a) => prefixes.some((x) => a.code.startsWith(x)) && re.test(a.description || '') && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) }));
    const debts = group(acc, DEBTS, -1); const bank = round2(-sumPrefix(acc, ['17', '42', '43']));
    const bal = balanceRatios(acc, p, days);
    return {
      year, asOf: end, final: end.endsWith('-12-31') && year < Number(today.slice(0, 4)),
      pnl: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, round2(v)])), openingStock: round2(sumPrefix(prev, ['3'])), balance: bal,
      fixed: group(acc, FIXED, 1), debts, totalDebts: round2(debts.reduce((s, x) => s + x.amount, 0)), financialDebt: bank, netDebt: round2(bank - bal.cash),
      wagesDetail: own.filter((a) => a.code.startsWith('62') && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) })),
      director: list(DIRECTOR, ['61', '62']), marketing: list(MARKETING, ['61', '64']),
    };
  }

  async sales(year) {
    const rows = (await this.pool.query(`SELECT d.deal_id AS id, d.customer, d.title, to_char(d.deal_closed_at, 'YYYY-MM-DD') AS date, COALESCE(f.total_excl, d.estimated_value) AS value
        FROM deals d LEFT JOIN deal_financials f ON f.deal_id = d.deal_id WHERE d.reopened_at IS NULL`)).rows;
    const today = FMT.format(new Date()); const s = salesOf(rows, year, today);
    return { ...s, historySince: rows.reduce((m, r) => (r.date < m ? r.date : m), today) };
  }

  async answers() {
    const r = (await this.pool.query("SELECT value FROM settings WHERE key = 'company_profile'")).rows[0];
    const v = (r && r.value) || {}; return { texts: v.texts || {}, team: v.team || [], group: v.group || { name: '', years: {} }, savedAt: v.savedAt || null };
  }

  async save(b) {
    const texts = {};
    for (const [k, v] of Object.entries((b && b.texts) || {}).slice(0, 80)) if (/^[a-z][a-z0-9_]{0,30}$/.test(k) && typeof v === 'string' && v.trim()) texts[k] = v.slice(0, 4000);
    const s = (v) => String(v == null ? '' : v).trim().slice(0, 120);
    const team = (Array.isArray(b && b.team) ? b.team : []).slice(0, 40).map((t) => ({ name: s(t.name), role: s(t.role), form: s(t.form), time: s(t.time) })).filter((t) => t.name || t.role);
    const group = cleanGroup(b && b.group);
    await this.pool.query("INSERT INTO settings (key, value) VALUES ('company_profile', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ texts, team, group, savedAt: new Date().toISOString() })]);
    return this.answers();
  }

  async get(year) {
    const books = []; let booksError = null;
    if (this.yuki && this.yuki.configured) {
      for (const y of [year, year - 1, year - 2]) {
        try { books.push(await this.books(y)); } catch (e) { booksError = e.message; break; } // eslint-disable-line no-await-in-loop
      }
    } else booksError = 'Yuki is niet gekoppeld.';
    const sales = await this.sales(year); const prev = await this.sales(year - 1);
    return { year, books: books.filter((x) => !x.empty), booksError, sales, prevSales: { orders: prev.orders, value: prev.value, valueKnown: prev.valueKnown, customers: prev.customers }, ...(await this.answers()) };
  }
}

module.exports = { CompanyProfileService, salesOf, activityOf, cleanGroup };
