/**
 * Bedrijfscijfers uit Yuki: omzet, brutomarge, EBITDA, nettowinst per week / maand / jaar,
 * en balansratio's (liquiditeit, solvabiliteit, klanten- en leverancierskrediet) op de laatste datum.
 * Belgisch rekeningstelsel (MAR). Yuki: debet positief, credit negatief.
 * Saldi per datum worden bewaard in yuki_balances; recente datums worden vaker ververst.
 */
const { YukiClient } = require('./yukiClient');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const iso = (d) => d.toISOString().slice(0, 10);
const FMT_BE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const todayBe = () => FMT_BE.format(new Date());
const addDays = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/** Som van de saldi van rekeningen waarvan de code met een van de prefixen begint. */
function sumPrefix(accounts, prefixes) {
  let t = 0;
  for (const a of accounts) if (prefixes.some((p) => a.code.startsWith(p))) t += a.amount;
  return t;
}

/** Resultatenrekening (bedragen positief = opbrengst/kost zoals je ze leest). */
function pnl(acc) {
  const revenue = -sumPrefix(acc, ['70']);
  const otherIncome = -sumPrefix(acc, ['71', '72', '73', '74']);
  const purchases = sumPrefix(acc, ['60']);
  const stockChange = sumPrefix(acc, ['609']); // voorraadwijziging (tussentijdse evaluatie van de accountant)
  const services = sumPrefix(acc, ['61']);
  const wages = sumPrefix(acc, ['62']);
  const depreciation = sumPrefix(acc, ['63']);
  const otherCosts = sumPrefix(acc, ['64']);
  const finCosts = sumPrefix(acc, ['65']);
  const finIncome = -sumPrefix(acc, ['75']);
  const nonRecurring = sumPrefix(acc, ['66']) + sumPrefix(acc, ['76']); // 66 kost (+), 76 opbrengst (-)
  const taxes = sumPrefix(acc, ['67']) + sumPrefix(acc, ['77']);
  const gross = revenue - purchases;
  const ebitda = revenue + otherIncome - purchases - services - wages - otherCosts;
  const ebit = ebitda - depreciation;
  const net = ebit + finIncome - finCosts - nonRecurring - taxes;
  const allocated = sumPrefix(acc, ['69', '79']); // al verdeeld (tantièmes, dividend, reserves): staat dan al bij 47 of in het eigen vermogen
  return { revenue, otherIncome, purchases, stockChange, services, wages, depreciation, otherCosts, finCosts, finIncome, nonRecurring, taxes, gross, ebitda, ebit, net, allocated };
}
const diff = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] - (b ? b[k] : 0)]));
function withPct(p) {
  const pct = (v) => (p.revenue > 0 ? round2((v / p.revenue) * 100) : null);
  const out = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, round2(v)]));
  return { ...out, grossPct: pct(p.gross), ebitdaPct: pct(p.ebitda), netPct: pct(p.net) };
}

/** Balansratio's op een datum. ytdNet: resultaat van het lopende jaar (nog niet in het eigen vermogen geboekt). */
function balanceRatios(acc, ytd, daysYtd) {
  const stock = sumPrefix(acc, ['3']);
  const receivables = sumPrefix(acc, ['40']);
  // rekeningen 48 met een debetsaldo (rekening-courant) zijn een tegoed, geen negatieve schuld
  const claims = acc.filter((a) => a.code.startsWith('48') && a.amount > 0).reduce((s, a) => s + a.amount, 0);
  const otherRec = sumPrefix(acc, ['41']) + claims;
  const cash = sumPrefix(acc, ['50', '51', '52', '53', '54', '55', '56', '57', '58']);
  const accrualsA = sumPrefix(acc, ['490', '491']);
  // btw- en wachtrekeningen (494 tot 499) samen: een tegoed of een schuld
  const vat = sumPrefix(acc, ['494', '495', '496', '497', '498', '499']);
  const currentAssets = stock + receivables + otherRec + cash + accrualsA + sumPrefix(acc, ['29']) + Math.max(0, vat);
  const payables = -sumPrefix(acc, ['44']);
  const currentLiab = -sumPrefix(acc, ['42', '43', '44', '45', '46', '47', '48', '492', '493']) + claims + Math.max(0, -vat);
  const fixedAssets = sumPrefix(acc, ['20', '21', '22', '23', '24', '25', '26', '27', '28']);
  const equity = -sumPrefix(acc, ['10', '11', '12', '13', '14', '15']) + ytd.net - (ytd.allocated || 0);
  const total = fixedAssets + currentAssets;
  const perDay = (v) => (daysYtd > 0 ? v / daysYtd : 0);
  return {
    cash: round2(cash), receivables: round2(receivables), payables: round2(payables), stock: round2(stock), claims: round2(claims), vat: round2(vat),
    currentAssets: round2(currentAssets), currentLiabilities: round2(currentLiab), equity: round2(equity), total: round2(total),
    currentRatio: currentLiab > 0 ? round2(currentAssets / currentLiab) : null,
    quickRatio: currentLiab > 0 ? round2((currentAssets - stock) / currentLiab) : null,
    solvency: total > 0 ? round2((equity / total) * 100) : null,
    // klanten/leveranciers zijn incl. btw, omzet/aankopen excl. btw: indicatief (dagen)
    dso: perDay(ytd.revenue) > 0 ? Math.round(receivables / perDay(ytd.revenue)) : null,
    dpo: perDay(ytd.purchases + ytd.services) > 0 ? Math.round(payables / perDay(ytd.purchases + ytd.services)) : null,
  };
}

/** ISO-weeknummer. */
function isoWeek(s) {
  const d = new Date(`${s}T12:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - firstThu) / 864e5 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
}

class YukiService {
  constructor({ pool, client = null, env = process.env }) {
    this.pool = pool;
    this.client = client || new YukiClient({ accessKey: env.YUKI_API_KEY, administrationId: env.YUKI_ADMIN_ID, baseUrl: env.YUKI_BASE_URL || 'https://api.yukiworks.be' });
    this.running = null;
    this.lastError = null;
  }

  get configured() { return this.client.configured; }

  /** Datums die we nodig hebben voor dit jaar: einde vorig jaar, 1 januari, elke zondag, elk maandeinde, vandaag. */
  static datesFor(year, today = todayBe()) {
    const end = `${year}-12-31` < today ? `${year}-12-31` : today;
    const set = new Set([`${year - 1}-12-31`, `${year}-01-01`, end]);
    for (let d = `${year}-01-01`; d <= end; d = addDays(d, 1)) {
      const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (wd === 0) set.add(d);
      if (addDays(d, 1).slice(8, 10) === '01') set.add(d);
    }
    return [...set].sort();
  }

  /** Hoe oud mag een bewaard saldo zijn (uren) voor we het opnieuw ophalen. */
  static maxAgeHours(date, today = todayBe()) {
    if (date >= today) return 1;
    if (date >= addDays(today, -42)) return 24;
    return 24 * 7;
  }

  async cached(dates) {
    const r = await this.pool.query('SELECT as_of::text AS d, accounts, fetched_at FROM yuki_balances WHERE as_of = ANY($1::date[])', [dates]);
    return new Map(r.rows.map((row) => [row.d, row]));
  }

  /** Ontbrekende of verouderde saldi ophalen (op de achtergrond, één tegelijk). */
  refresh(year) {
    if (!this.configured || this.running) return this.running;
    this.running = (async () => {
      try {
        const today = todayBe();
        const dates = YukiService.datesFor(year, today);
        const have = await this.cached(dates);
        for (const d of dates) {
          const row = have.get(d);
          const ageH = row ? (Date.now() - new Date(row.fetched_at).getTime()) / 36e5 : Infinity;
          if (ageH < YukiService.maxAgeHours(d, today)) continue;
          const accounts = await this.client.balances(d); // eslint-disable-line no-await-in-loop
          await this.pool.query( // eslint-disable-line no-await-in-loop
            `INSERT INTO yuki_balances (as_of, accounts, fetched_at) VALUES ($1, $2, now())
             ON CONFLICT (as_of) DO UPDATE SET accounts = EXCLUDED.accounts, fetched_at = now()`, [d, JSON.stringify(accounts)]);
        }
        this.lastError = null;
      } catch (e) { this.lastError = e.message; console.warn('[yuki]', e.message); } finally { this.running = null; }
    })();
    return this.running;
  }

  /** Overzicht voor het jaar uit de bewaarde saldi (+ start de verversing). */
  async summary(year) {
    if (!this.configured) return { configured: false };
    const today = todayBe();
    const dates = YukiService.datesFor(year, today);
    const have = await this.cached(dates);
    this.refresh(year);
    const missing = dates.filter((d) => !have.has(d));
    const acc = (d) => (have.get(d) ? have.get(d).accounts : null);
    const prevEnd = acc(`${year - 1}-12-31`);
    const jan1 = acc(`${year}-01-01`);
    if (!prevEnd || !jan1) return { configured: true, loading: true, missing: missing.length, total: dates.length, error: this.lastError };
    // Begint de resultatenrekening op 1 januari opnieuw bij nul? (anders: aftrekken van de stand op 31/12)
    const rev = (a) => Math.abs(sumPrefix(a, ['70']));
    const resets = rev(jan1) < 0.2 * rev(prevEnd) || rev(prevEnd) === 0;
    const base = resets ? pnl([]) : pnl(prevEnd);
    const cum = (d) => (acc(d) ? diff(pnl(acc(d)), base) : null);
    const end = dates[dates.length - 1];

    // weken (maandag–zondag; week 1 begint op 1 januari)
    const weeks = [];
    let prevDate = null;
    for (const d of dates.filter((x) => x >= `${year}-01-01` && (new Date(`${x}T12:00:00Z`).getUTCDay() === 0 || x === end))) {
      const c = cum(d); const p = prevDate ? cum(prevDate) : pnl([]);
      if (c && p) weeks.push({ week: isoWeek(d), from: prevDate ? addDays(prevDate, 1) : `${year}-01-01`, to: d, partial: d === end && new Date(`${d}T12:00:00Z`).getUTCDay() !== 0, ...withPct(diff(c, p)) });
      prevDate = d;
    }
    // maanden
    const months = [];
    let prevM = null;
    for (const d of dates.filter((x) => x >= `${year}-01-01` && (addDays(x, 1).slice(8, 10) === '01' || x === end))) {
      if (prevM && prevM.slice(0, 7) === d.slice(0, 7)) continue;
      const c = cum(d); const p = prevM ? cum(prevM) : pnl([]);
      if (c && p) months.push({ month: Number(d.slice(5, 7)), to: d, partial: d === end && addDays(d, 1).slice(8, 10) !== '01', ...withPct(diff(c, p)) });
      prevM = d;
    }
    const ytdRaw = cum(end);
    const ytd = ytdRaw ? withPct(ytdRaw) : null;
    const daysYtd = Math.round((new Date(`${end}T12:00:00Z`) - new Date(`${year}-01-01T12:00:00Z`)) / 864e5) + 1;
    return {
      configured: true, year, asOf: end, loading: missing.length > 0, missing: missing.length, total: dates.length, error: this.lastError,
      fetchedAt: have.get(end) ? have.get(end).fetched_at : null,
      ytd, weeks, months,
      balance: ytd && acc(end) ? { ...balanceRatios(acc(end), ytdRaw, daysYtd), openingStock: round2(sumPrefix(prevEnd, ['3'])) } : null,
    };
  }
}

module.exports = { YukiService, pnl, balanceRatios, sumPrefix, isoWeek };
