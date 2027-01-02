/**
 * Bedrijfsprofiel: de cijfers van de onderneming op één pagina (naslagwerk voor presentaties, bank, accountant).
 *  - boekhouding (Yuki): resultaat over drie jaar, balans, schulden, vaste activa, loonkost, marketing;
 *  - verkoop (gewonnen deals): nieuwe en terugkerende klanten, gemiddelde verkoop, per activiteit;
 *  - eigen antwoorden (team, positionering, doelen …) bewaard in settings 'company_profile'.
 * Enkel voor beheerders: er staan lonen en resultaten in.
 */
const { YukiClient } = require('../yuki/yukiClient');
const { YukiService, pnl, balanceRatios, sumPrefix } = require('../yuki/yukiService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const RETURN_DAYS = 30; // bestelling meer dan 30 dagen na de eerste = terugkerende klant

const FIXED = { 20: 'Oprichtingskosten', 21: 'Immateriële vaste activa', 22: 'Terreinen en gebouwen', 23: 'Installaties, machines en gereedschap', 24: 'Meubilair en voertuigen', 25: 'Leasing', 26: 'Overige materiële vaste activa', 27: 'Activa in aanbouw', 28: 'Financiële vaste activa' };
const DEBTS = { 17: 'Leningen op meer dan 1 jaar', 42: 'Leningen: deel dat dit jaar vervalt', 43: 'Financiële schulden op korte termijn', 44: 'Leveranciers', 45: 'Belastingen, lonen en sociale lasten', 46: 'Ontvangen voorschotten', 47: 'Schulden uit resultaatverwerking', 48: 'Overige schulden (o.a. rekening-courant)' };
const MARKETING = /reclame|publici|market|advert|sponsor|beurs|beurzen|drukwerk|website|promotie|relatiegeschenk/i;
const DIRECTOR = /bestuurder|zaakvoerder|bedrijfsleider|management|tanti[eè]m/i;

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

/** Jaren voor de evolutie: een jaar waarvan de cockpit enkel een stuk kent (begin van de historiek) telt niet mee. */
function historyYears(since, year, max = 5) {
  const from = Number(since.slice(0, 4)) + (since.slice(5) > '01-31' ? 1 : 0); const out = [];
  for (let y = year; y >= from && out.length < max; y -= 1) out.push(y);
  return out.length ? out : [year];
}

const group = (acc, names, sign) => Object.entries(names).map(([p, name]) => ({ code: p, name, amount: round2(sign * sumPrefix(acc, [p])) })).filter((x) => Math.abs(x.amount) >= 1);

const GROUP_FIELDS = ['revenue', 'gross', 'ebitda', 'net', 'cash', 'debt', 'equity', 'assets', 'fees', 'tantiemes', 'dividends', 'participation', 'interco'];
/** Tweede vennootschap: per jaar enkel gekende velden, en enkel getallen. */
function cleanGroup(g) {
  const years = {};
  for (const [y, v] of Object.entries((g && g.years) || {}).slice(0, 12)) {
    if (!/^20\d\d$/.test(y) || !v || typeof v !== 'object') continue;
    const row = {};
    for (const k of GROUP_FIELDS) if (v[k] !== '' && v[k] != null && Number.isFinite(Number(v[k])) && Math.abs(Number(v[k])) < 1e10) row[k] = Number(v[k]);
    if (Object.keys(row).length) years[y] = row;
  }
  return { name: String((g && g.name) || '').trim().slice(0, 80), years };
}

const TANT = /tanti[eè]m/i;
/**
 * Cijfers van de tweede vennootschap (g) en de onderlinge verrichtingen met Ecofinity (main), afgeleid uit de rekeningnamen.
 * Omzet = klasse 70, plus tantièmes en huur die onder andere opbrengsten (74/75) geboekt zijn.
 */
function groupFigures(g, main, name) {
  const p = g.out.pnl; const word = String(name || '').toLowerCase().split(/[\s.,]+/).find((w) => w.length > 2) || null;
  const has = (a, w) => !!w && String(a.description || '').toLowerCase().includes(w);
  const pick = (rows, prefixes, test) => rows.filter((a) => prefixes.some((x) => a.code.startsWith(x)) && Math.abs(a.amount) >= 1 && test(a));
  const sum = (rows) => round2(Math.abs(rows.reduce((s, a) => s + a.amount, 0)));
  // vergoeding die Ecofinity als kost boekt (management, tantièmes in de kosten) en tantièmes uit de winstverdeling (69)
  const got = pick(g.own, ['70', '74', '75'], (a) => TANT.test(a.description));
  const cost = pick(main.own, ['61', '62', '64'], (a) => TANT.test(a.description) || has(a, word) || (a.code.startsWith('61') && DIRECTOR.test(a.description)));
  const split = pick(main.own, ['69'], (a) => TANT.test(a.description) || /bestuurder|zaakvoerder/i.test(a.description));
  const fin = sum(got.filter((a) => a.code.startsWith('75'))); // als financiële opbrengst geboekt: hoort bij de omzet
  const rentIn = pick(g.own, ['70', '74'], (a) => /huur/i.test(a.description)); const rentOut = pick(main.own, ['61'], (a) => /huur/i.test(a.description));
  const aside = (rows) => rows.filter((a) => a.code.startsWith('74')).reduce((s, a) => s - a.amount, 0);
  const income = round2(p.revenue + aside(got) + aside(rentIn) + fin); const auto = {}; const found = [];
  const note = (label, rows, where) => rows.forEach((a) => found.push({ label, where, code: a.code, name: a.description, amount: round2(Math.abs(a.amount)) }));
  // huur van gebouw, machines en voertuigen: hoogstens wat Ecofinity ook als huur boekte (de rest is van derden)
  const rent = round2(Math.min(sum(rentIn), sum(rentOut)));
  if (cost.length || rent) auto.fees = round2(sum(cost) + rent);
  note('Vergoeding als kost', cost, 'main'); if (rent) { note('Huur ontvangen', rentIn, 'group'); note('Huur als kost', rentOut, 'main'); }
  // tantièmes: wat de tweede vennootschap zelf zo boekte; anders hoogstens wat er dat jaar op haar gewone omzetrekening boven de vergoeding binnenkwam
  const plain = sum(pick(g.own, ['70'], (a) => /^omzet$/i.test(String(a.description).trim())));
  if (got.length) { auto.tantiemes = sum(got); note('Tantièmes ontvangen', got, 'group'); } else if (split.length) auto.tantiemes = round2(Math.min(sum(split), Math.max(0, plain - sum(cost))));
  note('Tantièmes uit de winstverdeling', split, 'main');
  const div = pick(g.own, ['75'], (a) => /dividend/i.test(a.description)); if (div.length) { auto.dividends = sum(div); note('Dividenden', div, 'group'); }
  const part = pick(g.acc, ['28'], (a) => has(a, 'ecofinity')); if (part.length) { auto.participation = sum(part); note('Aandelen', part, 'group'); }
  const ic = pick(g.acc, ['17', '29', '41', '48'], (a) => has(a, 'ecofinity')); const icMain = pick(main.acc, ['17', '29', '41', '48'], (a) => has(a, word));
  if (ic.length || icMain.length) { const r = ic.length ? ic : icMain; auto.interco = sum(r); note('Onderling openstaand', r, ic.length ? 'group' : 'main'); }
  const pay = g.own.filter((a) => (a.code.startsWith('62') || (a.code.startsWith('61') && DIRECTOR.test(a.description || ''))) && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) }));
  return { revenue: income, gross: round2(income - p.purchases), ebitda: round2(p.ebitda + fin), net: p.net, cash: g.out.balance.cash, debt: g.out.financialDebt, equity: g.out.balance.equity, assets: g.out.balance.total,
    ...auto, known: cost.length > 0 || got.length > 0 || split.length > 0, found, pay, marketing: g.out.marketing || [], income: g.own.filter((a) => a.code.startsWith('7') && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(-a.amount) })) };
}

class CompanyProfileService {
  constructor({ pool, yuki, env = process.env, makeClient = (o) => new YukiClient(o) }) { this.pool = pool; this.yuki = yuki; this.env = env; this.makeClient = makeClient; }

  /** Bron voor Ecofinity zelf: de gewone Yuki-koppeling en haar bewaarde saldi. */
  get _main() {
    return { client: this.yuki.client, cached: (dates) => this.yuki.cached(dates),
      store: (d, json) => this.pool.query('INSERT INTO yuki_balances (as_of, accounts, fetched_at) VALUES ($1, $2, now()) ON CONFLICT (as_of) DO UPDATE SET accounts = EXCLUDED.accounts, fetched_at = now()', [d, json]) };
  }

  /** Bron voor de tweede vennootschap: aparte tabel, zodat de cijfers nooit door elkaar lopen. */
  _groupSource(client) {
    const id = client.administrationId;
    return { client, wide: true,
      cached: async (dates) => new Map((await this.pool.query('SELECT as_of::text AS d, accounts, fetched_at FROM yuki_group_balances WHERE admin_id = $1 AND as_of = ANY($2::date[])', [id, dates])).rows.map((r) => [r.d, r])),
      store: (d, json) => this.pool.query('INSERT INTO yuki_group_balances (admin_id, as_of, accounts, fetched_at) VALUES ($1, $2, $3, now()) ON CONFLICT (admin_id, as_of) DO UPDATE SET accounts = EXCLUDED.accounts, fetched_at = now()', [id, d, json]) };
  }

  /** Saldi op enkele datums: bewaarde stand, of nu ophalen. */
  async _balances(dates, src) {
    const have = await src.cached(dates);
    const today = FMT.format(new Date());
    for (const d of dates) {
      const row = have.get(d); const age = row ? (Date.now() - new Date(row.fetched_at).getTime()) / 36e5 : Infinity;
      if (age < YukiService.maxAgeHours(d, today)) continue;
      try {
        const accounts = await src.client.balances(d); // eslint-disable-line no-await-in-loop
        await src.store(d, JSON.stringify(accounts)); // eslint-disable-line no-await-in-loop
        have.set(d, { accounts, fetched_at: new Date() });
      } catch (e) { if (!row) throw fail(502, /^Yuki/.test(e.message) ? e.message : `Yuki: ${e.message}`); } // verouderde stand is beter dan niets
    }
    return have;
  }

  async books(year) { return (await this._year(year, this._main)).out; }

  /** Jaarcijfers uit een administratie: samenvatting (out) en de rekeningen erachter (own: resultaat van dit jaar, acc: balans). */
  async _year(year, src) {
    const today = FMT.format(new Date()); const end = `${year}-12-31` < today ? `${year}-12-31` : today;
    const b = await this._balances([...new Set([`${year - 1}-12-31`, `${year}-01-01`, end])], src);
    const prev = b.get(`${year - 1}-12-31`).accounts; const jan1 = b.get(`${year}-01-01`).accounts; const acc = b.get(end).accounts;
    const rev = (a) => Math.abs(sumPrefix(a, [src.wide ? '7' : '70']));
    const resets = rev(prev) === 0 || rev(jan1) < 0.2 * rev(prev); // begint de resultatenrekening op 1 januari bij nul?
    const before = new Map(resets ? [] : prev.map((a) => [a.code, a.amount]));
    const own = acc.map((a) => (/^[67]/.test(a.code) ? { ...a, amount: a.amount - (before.get(a.code) || 0) } : a));
    const p = pnl(own); if (src.wide ? !acc.some((a) => a.amount) : !p.revenue) return { out: { year, asOf: end, empty: true }, own, acc };
    const days = Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${year}-01-01T12:00:00Z`)) / 864e5) + 1;
    const list = (re, prefixes) => own.filter((a) => prefixes.some((x) => a.code.startsWith(x)) && re.test(a.description || '') && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) }));
    // debetsaldo op 48 = tegoed, geen schuld
    const debts = group(acc.filter((a) => !(a.code.startsWith('48') && a.amount > 0)), DEBTS, -1); const bank = round2(-sumPrefix(acc, ['17', '42', '43']));
    const bal = balanceRatios(acc, p, days);
    return { own, acc, out: {
      year, asOf: end, final: end.endsWith('-12-31') && year < Number(today.slice(0, 4)),
      pnl: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, round2(v)])), openingStock: round2(sumPrefix(prev, ['3'])), balance: bal,
      fixed: group(acc, FIXED, 1), debts, totalDebts: round2(debts.reduce((s, x) => s + x.amount, 0)), financialDebt: bank, netDebt: round2(bank - bal.cash),
      wagesDetail: own.filter((a) => a.code.startsWith('62') && Math.abs(a.amount) >= 1).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) })),
      director: list(DIRECTOR, ['61', '62', '69']), related: acc.filter((a) => /^(16|18|19|28|41|47|48|49|59|0|8|9)/.test(a.code) && Math.abs(a.amount) >= 1).concat(own.filter((a) => /^69/.test(a.code) && Math.abs(a.amount) >= 1)).map((a) => ({ code: a.code, name: a.description, amount: round2(a.amount) })), marketing: list(MARKETING, ['61', '64']),
    } };
  }

  /** De tweede vennootschap in Yuki vinden: vaste instelling, of de enige andere administratie waar de sleutel bij kan. */
  async _groupClient(name) {
    const own = this.yuki.client; const e = this.env;
    const client = this.makeClient({ accessKey: e.YUKI_GROUP_API_KEY || own.accessKey, administrationId: e.YUKI_GROUP_ADMIN_ID || null, baseUrl: e.YUKI_BASE_URL || undefined });
    const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
    let list = [];
    try { list = await client.administrations(); } catch (err) { if (!client.administrationId) throw err; }
    if (client.administrationId) return { client, name: (list.find((a) => same(a.id, client.administrationId)) || {}).name || name || 'Tweede vennootschap' };
    const others = list.filter((a) => !same(a.id, own.administrationId));
    const pick = others.length === 1 ? others[0] : others.find((a) => name && a.name.toLowerCase().includes(name.toLowerCase()));
    if (!pick) throw fail(409, others.length ? 'De Yuki-sleutel ziet meer dan één andere administratie. Vul hieronder de naam van de tweede vennootschap in en bewaar.' : 'De Yuki-sleutel van de cockpit ziet enkel Ecofinity. Voor de tweede vennootschap is een eigen sleutel nodig.');
    client.administrationId = pick.id; return { client, name: pick.name };
  }

  /** { client, name } van de tweede vennootschap, voor andere onderdelen. */
  async groupClient() { return this._groupClient((await this.answers()).group.name); }

  /** Cijfers van de tweede vennootschap over drie jaar, met wat de cockpit herkent als onderlinge verrichtingen. */
  async group(year) {
    if (!this.yuki || !this.yuki.configured) return { linked: false, error: 'Yuki is niet gekoppeld.' };
    const saved = (await this.answers()).group;
    try {
      const { client, name } = await this._groupClient(saved.name); const src = this._groupSource(client); const years = {};
      for (const y of [year, year - 1, year - 2]) {
        const g = await this._year(y, src); if (g.out.empty) continue; // eslint-disable-line no-await-in-loop
        const main = await this._year(y, this._main); // eslint-disable-line no-await-in-loop
        years[y] = { asOf: g.out.asOf, final: g.out.final, ...groupFigures(g, main, name) };
      }
      return { linked: true, name, years };
    } catch (e) { return { linked: false, error: e.message }; }
  }

  async _deals() {
    return (await this.pool.query(`SELECT d.deal_id AS id, d.customer, d.title, to_char(d.deal_closed_at, 'YYYY-MM-DD') AS date, COALESCE(f.total_excl, d.estimated_value) AS value
        FROM deals d LEFT JOIN deal_financials f ON f.deal_id = d.deal_id WHERE d.reopened_at IS NULL AND d.deal_id NOT LIKE 'regie-%'`)).rows;
  }

  /** Verkoop van het gekozen jaar en van de jaren ervoor (nieuwste eerst, hoogstens vijf volledige jaren). */
  async sales(year) {
    const rows = await this._deals(); const today = FMT.format(new Date());
    const since = rows.reduce((m, r) => (r.date < m ? r.date : m), today);
    const history = historyYears(since, year).map((y) => { const { activities, byMonth, ...s } = salesOf(rows, y, today); return { ...s, asOf: `${y}-12-31` < today ? `${y}-12-31` : today }; });
    return { ...salesOf(rows, year, today), historySince: since, history };
  }

  async answers() {
    const r = (await this.pool.query("SELECT value FROM settings WHERE key = 'company_profile'")).rows[0];
    const v = (r && r.value) || {}; return { texts: v.texts || {}, team: v.team || [], group: v.group || { name: '', years: {} }, savedAt: v.savedAt || null };
  }

  /** Bewaren. Met patch: enkel wat meegestuurd is, zodat een oud tabblad nooit andere antwoorden overschrijft. Eén tegelijk. */
  save(b) {
    const run = () => this._save(b || {});
    const p = (this._saving || Promise.resolve()).then(run, run); this._saving = p.catch(() => {}); return p;
  }

  async _save(b) {
    const old = b.patch ? await this.answers() : { texts: {}, team: [], group: null };
    const texts = { ...old.texts };
    for (const [k, v] of Object.entries(b.texts || {}).slice(0, 80)) {
      if (!/^[a-z][a-z0-9_]{0,30}$/.test(k) || typeof v !== 'string') continue;
      if (v.trim()) texts[k] = v.slice(0, 4000); else delete texts[k];
    }
    const s = (v) => String(v == null ? '' : v).trim().slice(0, 120); const day = (v) => (/^(19|20)\d\d-\d\d-\d\d$/.test(String(v || '')) && !Number.isNaN(Date.parse(v)) ? String(v) : '');
    const team = b.patch && !Array.isArray(b.team) ? old.team : (Array.isArray(b.team) ? b.team : []).slice(0, 40).map((t) => ({ name: s(t.name), role: s(t.role), form: s(t.form), time: s(t.time),
      kind: ['arbeider', 'bediende'].includes(t.kind) ? t.kind : '', pct: Number(t.pct) > 0 && Number(t.pct) <= 100 ? Number(t.pct) : null, from: day(t.from), to: day(t.to) })).filter((t) => t.name || t.role);
    const group = b.patch && !b.group ? old.group : cleanGroup(b.group);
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
    const sales = await this.sales(year);
    return { year, books: books.filter((x) => !x.empty), booksError, sales, ...(await this.answers()) };
  }
}

module.exports = { CompanyProfileService, salesOf, historyYears, activityOf, cleanGroup, groupFigures };
