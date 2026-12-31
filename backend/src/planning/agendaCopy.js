/**
 * Eigen kopie van de Teamleader-agenda (tabel agenda_copy). Enkel om te lezen: Teamleader blijft de bron.
 *  - zoeken in de Planning zonder te wachten op Teamleader;
 *  - de controle "Alles gefactureerd?" ziet ook afspraken die intussen verwijderd zijn (gone_at).
 * Elk kwartier de laatste twee maanden en alles wat komt; 's nachts de volledige agenda.
 */
const { createHash } = require('crypto');

const EVERY_MS = 15 * 60 * 1000;
const FULL_MS = 20 * 60 * 60 * 1000; const FULL_LATE_MS = 48 * 60 * 60 * 1000;
const BACK_DAYS = 60;
const FULL_FROM = '2015-01-01';
const WO_SINCE = '2026-12-07';
const FULL_KEY = 'agenda_copy_full';
const FMT_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Brussels', hour: '2-digit', hour12: false });
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const back = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const COLS = `event_id, title, description, date::text AS date, end_date::text AS end_date, start_time, end_time, user_ids, customer, deal_id, activity_type_id, gone_at`;

/** Rij -> agenda-item, zelfde vorm als toItem() in agendaService. */
const toCopyItem = (r) => ({ id: r.event_id, title: r.title, description: r.description || '', date: r.date, endDate: r.end_date, start: r.start_time, end: r.end_time, userIds: [...(r.user_ids || [])],
  activityTypeId: r.activity_type_id || null, customer: r.customer || null, dealId: r.deal_id || null, proposal: /\(voorstel\)\s*$/i.test(r.title || ''), source: 'teamleader', goneAt: r.gone_at || null });

class AgendaCopy {
  constructor({ pool, agenda }) { this.pool = pool; this.agenda = agenda; this._hash = new Map(); this._last = 0; this._full = undefined; this._running = null; this.lastRun = null; }

  async fullAt() {
    if (this._full === undefined) { const r = (await this.pool.query('SELECT value FROM settings WHERE key = $1', [FULL_KEY])).rows[0]; this._full = (r && r.value && Date.parse(r.value.at)) || null; }
    return this._full;
  }

  /** Is de volledige agenda minstens één keer opgehaald en recent bijgewerkt? */
  async ready() { return !!(await this.fullAt().catch(() => null)) && Date.now() - this._last < 2 * 60 * 60 * 1000; }

  /** Gewijzigde afspraken bewaren (ongewijzigde kosten geen verkeer naar de databank). */
  async save(items) {
    const list = [];
    for (const it of items) {
      const row = { event_id: String(it.id), title: it.title, description: String(it.description || '').slice(0, 1500), date: it.date, end_date: it.endDate || it.date, start_time: it.start, end_time: it.end, user_ids: it.tlUserIds || it.userIds || [],
        customer: it.customer || null, deal_id: it.dealId || null, activity_type_id: it.activityTypeId || null };
      row.search = fold(`${row.title} ${(row.customer && row.customer.name) || ''} ${row.description}`).slice(0, 2000);
      const h = createHash('md5').update(JSON.stringify(row)).digest('base64'); if (this._hash.get(row.event_id) === h) continue;
      list.push([row, h]);
    }
    for (let n = 0; n < list.length; n += 200) {
      const part = list.slice(n, n + 200);
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO agenda_copy (event_id, title, description, date, end_date, start_time, end_time, user_ids, customer, deal_id, activity_type_id, search)
        SELECT DISTINCT ON (event_id) event_id, title, description, date, end_date, start_time, end_time, ARRAY(SELECT jsonb_array_elements_text(user_ids)), NULLIF(customer, 'null'::jsonb), deal_id, activity_type_id, search
          FROM jsonb_to_recordset($1::jsonb) AS x(event_id text, title text, description text, date date, end_date date, start_time text, end_time text, user_ids jsonb, customer jsonb, deal_id text, activity_type_id text, search text)
        ON CONFLICT (event_id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, date = EXCLUDED.date, end_date = EXCLUDED.end_date, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, user_ids = EXCLUDED.user_ids,
          customer = CASE WHEN EXCLUDED.customer->>'id' = agenda_copy.customer->>'id' AND EXCLUDED.customer->>'name' IS NULL THEN agenda_copy.customer ELSE EXCLUDED.customer END,
          deal_id = EXCLUDED.deal_id, activity_type_id = EXCLUDED.activity_type_id, search = EXCLUDED.search, gone_at = NULL, updated_at = now()`, [JSON.stringify(part.map((x) => x[0]))]);
      for (const [row, h] of part) if (!row.customer || row.customer.name) this._hash.set(row.event_id, h);
    }
    return list.length;
  }

  /** In de cockpit geannuleerd: meteen als verwijderd noteren. */
  async gone(id) { this._hash.delete(String(id)); await this.pool.query('UPDATE agenda_copy SET gone_at = now(), updated_at = now() WHERE event_id = $1 AND gone_at IS NULL', [String(id)]); }

  /** Namen die we al kennen niet opnieuw aan Teamleader vragen. */
  async _knownNames(items) {
    const names = this.agenda._names; const ids = [...new Set(items.filter((i) => i.customer && !names.has(i.customer.id)).map((i) => i.customer.id))];
    if (!ids.length) return;
    for (const r of (await this.pool.query("SELECT DISTINCT ON (customer->>'id') customer->>'id' AS id, customer->>'name' AS name FROM agenda_copy WHERE customer->>'id' = ANY($1) AND customer->>'name' IS NOT NULL", [ids])).rows) names.set(r.id, r.name);
  }

  run({ force = false, full = false, now = new Date() } = {}) {
    if (this._running) return this._running;
    if (!force && Date.now() - this._last < EVERY_MS) return Promise.resolve({ skipped: true });
    this._running = this._run(full, now).finally(() => { this._running = null; });
    return this._running;
  }

  async _run(wantFull, now) {
    const at = await this.fullAt(); const age = at ? now.getTime() - at : Infinity; const hour = Number(FMT_HOUR.format(now)) % 24;
    const full = wantFull || age > FULL_LATE_MS || (age > FULL_MS && (hour >= 20 || hour < 6));
    const from = full ? FULL_FROM : back(FMT_DAY.format(now), BACK_DAYS);
    const seen = new Set(); let changed = 0; const { toItem } = require('./agendaService');
    const complete = await this.agenda.source.eachPage(from, async (events) => {
      const items = events.filter((e) => e.starts_at).map(toItem);
      await this._knownNames(items); await this.agenda._fillNames(items);
      changed += await this.save(items); items.forEach((i) => seen.add(i.id));
    }, { maxPages: full ? 400 : 60 });
    let gone = 0;
    // enkel na een volledige lezing, en nooit een leeg antwoord als "alles verwijderd" lezen
    if (complete && seen.size) {
      const have = (await this.pool.query('SELECT event_id FROM agenda_copy WHERE gone_at IS NULL AND date >= $1::date AND updated_at < $2', [from, now])).rows.map((r) => r.event_id).filter((id) => !seen.has(id));
      if (have.length && have.length <= Math.max(25, seen.size * 0.2)) { have.forEach((id) => this._hash.delete(id)); await this.pool.query('UPDATE agenda_copy SET gone_at = now(), updated_at = now() WHERE event_id = ANY($1)', [have]); gone = have.length; }
      else if (have.length) console.warn(`[agendakopie] ${have.length} afspraken ontbreken ineens: niets als verwijderd genoteerd.`);
    }
    // werkbonnen die in Teamleader gemaakt zijn: enkel nakijken bij voorbije afspraken van een klant (de laatste 2 weken, 's nachts alles van 2 maanden)
    const today = FMT_DAY.format(now); const since = back(today, full ? BACK_DAYS : 14);
    const past = (await this.ending(since > WO_SINCE ? since : WO_SINCE, today)).filter((e) => !e.goneAt && (e.customer || e.dealId));
    await this.agenda._knownStatus(past.map((e) => e.id)); this.agenda._checkWorkOrders(past.map((e) => ({ ...e, startsAtMs: 0 })));
    if (full && complete) { this._full = now.getTime(); await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [FULL_KEY, JSON.stringify({ at: now.toISOString(), n: seen.size })]); }
    this._last = Date.now(); this.lastRun = { at: now.toISOString(), full, seen: seen.size, changed, gone, complete };
    if (full || gone) console.log(`[agendakopie] ${full ? 'volledig' : 'recent'}: ${seen.size} gelezen, ${changed} gewijzigd, ${gone} verwijderd`);
    return this.lastRun;
  }

  /** Alle woorden komen voor in titel, klantnaam of omschrijving. */
  async search(term, max = 1000) {
    const words = fold(term).split(/\s+/).filter(Boolean).map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
    return (await this.pool.query(`SELECT ${COLS} FROM agenda_copy WHERE gone_at IS NULL AND search LIKE ALL($1::text[]) ORDER BY date DESC LIMIT $2`, [words, max])).rows.map(toCopyItem);
  }

  /** Bestaande afspraken die (deels) in de periode vallen. */
  async between(from, to) { return (await this.pool.query(`SELECT ${COLS} FROM agenda_copy WHERE gone_at IS NULL AND end_date >= $1::date AND date <= $2::date`, [from, to])).rows.map(toCopyItem); }

  async byId(id) { const r = (await this.pool.query(`SELECT ${COLS} FROM agenda_copy WHERE event_id = $1`, [String(id)])).rows[0]; return r ? toCopyItem(r) : null; }

  /** Afspraken die eindigen in de periode, ook verwijderde (goneAt). */
  async ending(from, to) { return (await this.pool.query(`SELECT ${COLS} FROM agenda_copy WHERE end_date BETWEEN $1::date AND $2::date`, [from, to])).rows.map(toCopyItem); }
}

module.exports = { AgendaCopy, toCopyItem };
