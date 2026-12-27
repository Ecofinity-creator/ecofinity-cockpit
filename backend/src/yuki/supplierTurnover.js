/**
 * Aankopen per leverancier en per maand, uit de boekingen in Yuki (GLAccountTransactions, enkel lezen).
 * Bron = de kostenrekeningen: 60 (handelsgoederen, zonder 609 voorraadwijziging) en 61 (diensten en diverse). De bedragen
 * zijn dus excl. btw en creditnota's gaan er vanzelf af. Bewaard per maand, zodat Yuki niet telkens opnieuw bevraagd wordt
 * (Yuki laat maar een beperkt aantal vragen per dag toe: één per maand).
 */
const FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const YEARS = 5; const HOUR = 36e5; const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const monthEnd = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
const groupOf = (code) => (/^609/.test(code) ? null : /^60/.test(code) ? '60' : /^61/.test(code) ? '61' : null);

/** Boekingen van een maand -> [{ contact, grp, amount, n }]; contact '' = boeking zonder leverancier. Pure functie, getest. */
function aggregate(transactions, month) {
  const m = new Map();
  for (const t of transactions) {
    const grp = groupOf(String(t.code || '')); if (!grp || String(t.date || '').slice(0, 7) !== month) continue;
    const contact = String(t.contact || '').replace(/\s+/g, ' ').trim(); const k = `${grp}|${contact.toLowerCase()}`;
    const x = m.get(k) || { contact, grp, amount: 0, n: 0 }; x.amount += Number(t.amount) || 0; x.n += 1; m.set(k, x);
  }
  return [...m.values()].map((x) => ({ ...x, amount: round2(x.amount) }));
}

/** Maanden die (opnieuw) opgehaald moeten worden, nieuwste eerst: recente dagelijks, dit en vorig jaar wekelijks, oudere om de 90 dagen. */
function dueMonths(fetched, today, now = Date.now()) {
  const [y, mo] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))]; const out = [];
  for (let i = 0; i < YEARS * 12; i += 1) {
    const d = new Date(Date.UTC(y, mo - 1 - i, 1)); if (d.getUTCFullYear() <= y - YEARS) break;
    const m = d.toISOString().slice(0, 7); const at = fetched.get(m); const age = at ? now - new Date(at).getTime() : Infinity;
    if (age > (i < 3 ? 20 : d.getUTCFullYear() >= y - 1 ? 7 * 24 : 90 * 24) * HOUR) out.push(m);
  }
  return out;
}

const ALIAS = { 'oeg hessisch o': 'oeg', 'q cells benelux': 'hanwha q cells' }; // zelfde leverancier, andere naam in de boekhouding
/** Zelfde leverancier in twee boekhoudingen: rechtsvorm, leestekens en hoofdletters tellen niet mee. */
const keyOf = (name) => { const k = String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f.]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\b(nv|bv|bvba|srl|sprl|sa|cv|cvba|vof|gmbh|ltd)\b/g, ' ').replace(/\s+/g, ' ').trim(); return ALIAS[k] || k || String(name || '').toLowerCase().trim(); };

/** Rijen { entity, m, contact, grp, amount } (oudste eerst) -> leveranciers met bedragen per vennootschap, soort en maand. Pure functie, getest. */
function combine(rows, own = []) {
  const mine = new Set(own.map(keyOf)); const by = new Map();
  for (const r of rows) {
    const k = keyOf(r.contact); const s = by.get(k) || { name: r.contact, months: {} }; s.name = r.contact; // schrijfwijze van de recentste boeking
    if (k && mine.has(k)) s.interco = true; // facturen tussen de twee vennootschappen
    const e = (s.months[r.entity] = s.months[r.entity] || {}); const g = (e[r.grp] = e[r.grp] || {}); g[r.m] = round2((g[r.m] || 0) + Number(r.amount)); by.set(k, s);
  }
  return [...by.values()];
}

class SupplierTurnoverService {
  /** group: async () -> { client, name } van de tweede vennootschap (fout of null = enkel Ecofinity). */
  constructor({ pool, client, group = null }) { this.pool = pool; this.client = client; this.group = group; this.running = false; this.error = null; this._failedAt = 0; this.groupName = null; this.groupError = null; }

  async _sources() {
    const out = [{ entity: 'main', client: this.client }];
    if (this.group && !this._group) {
      try { this._group = await this.group(); this.groupName = this._group && this._group.name; this.groupError = null; } catch (e) { this.groupError = e.message; }
    }
    if (this._group) out.push({ entity: 'group', client: this._group.client });
    return out;
  }

  async _due() {
    const rows = (await this.pool.query("SELECT entity, to_char(month, 'YYYY-MM') AS m, fetched_at FROM yuki_purchase_fetch")).rows; const today = FMT.format(new Date());
    return (await this._sources()).flatMap(({ entity, client }) => dueMonths(new Map(rows.filter((r) => r.entity === entity).map((r) => [r.m, r.fetched_at])), today).map((m) => ({ entity, client, m })));
  }

  async refresh() {
    if (this.running || !this.client.configured) return;
    this.running = true;
    try {
      for (const { entity, client, m } of await this._due()) {
        const list = aggregate(await client.transactions(`${m}-01`, monthEnd(m)), m); // eslint-disable-line no-await-in-loop
        const c = await this.pool.connect(); // eslint-disable-line no-await-in-loop
        try {
          /* eslint-disable no-await-in-loop */
          await c.query('BEGIN'); await c.query('DELETE FROM yuki_purchase_months WHERE entity = $1 AND month = $2', [entity, `${m}-01`]);
          for (const x of list) await c.query('INSERT INTO yuki_purchase_months (entity, month, contact, grp, amount, n) VALUES ($1,$2,$3,$4,$5,$6)', [entity, `${m}-01`, x.contact, x.grp, x.amount, x.n]);
          await c.query('INSERT INTO yuki_purchase_fetch (entity, month, fetched_at) VALUES ($1, $2, now()) ON CONFLICT (entity, month) DO UPDATE SET fetched_at = now()', [entity, `${m}-01`]);
          await c.query('COMMIT');
          /* eslint-enable no-await-in-loop */
        } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      }
      this.error = null;
    } catch (e) { this.error = e.message; this._failedAt = Date.now(); console.warn('[leveranciers] ophalen uit Yuki mislukt:', e.message); } finally { this.running = false; }
  }

  async overview({ force = false } = {}) {
    if (!this.client.configured) return { configured: false };
    const due = await this._due();
    if (due.length && !this.running && (force || Date.now() - this._failedAt > 10 * 60 * 1000)) this.refresh(); // op de achtergrond
    const rows = (await this.pool.query("SELECT entity, to_char(month, 'YYYY-MM') AS m, contact, grp, amount FROM yuki_purchase_months ORDER BY month, entity DESC")).rows;
    const today = FMT.format(new Date()); const y = Number(today.slice(0, 4));
    const last = (await this.pool.query('SELECT max(fetched_at) AS at FROM yuki_purchase_fetch')).rows[0];
    return { configured: true, today, years: Array.from({ length: YEARS }, (_, i) => y - i), suppliers: combine(rows, ['Ecofinity', this.groupName || 'ISJA']), group: this.groupName, groupError: this.groupError,
      loading: this.running ? due.length : 0, waiting: due.length, error: this.error, fetchedAt: last ? last.at : null };
  }
}

module.exports = { SupplierTurnoverService, aggregate, combine, dueMonths, keyOf, monthEnd };
