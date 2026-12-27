/**
 * Titel van de werkbon bij een tijdsregistratie. Teamleader geeft bij de uren enkel "Werkbon"; de titel staat op de
 * afspraak waar de werkbon van gemaakt is (events.list). Koppeling: zelfde klant, zelfde dag, zelfde medewerker.
 */
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const dayOf = (iso) => { const t = Date.parse(iso || ''); return Number.isNaN(t) ? null : DAY.format(new Date(t)); };
const customerOf = (id) => (e) => (e.links || []).some((l) => (l.type === 'contact' || l.type === 'company') && l.id === id);
const MAX_PAGES = 40; const KEEP_MS = 10 * 60 * 1000;

const LOOK_BACK = 10; // dagen: een werkbon wordt soms pas later gemaakt
const back = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };

/**
 * Titel per registratie. Pure functie, getest.
 * De datum van de registratie kan de dag van de werkbon zijn, niet die van het werk. De duur verraadt het: een werkbon
 * van een afspraak neemt haar uren over. Klopt de duur niet met die dag, dan kijken we ook naar de dagen ervoor.
 * { title, sure, day, check, others }: day = andere werkdag (duur past enkel daar), sure = medewerker stond op de afspraak,
 * check = duur past bij geen enkele afspraak, others = andere afspraken van die medewerker in de dagen ervoor.
 */
function matchTitles(entries, events) {
  const evs = (events || []).filter((e) => e && e.title && e.starts_at).map((e) => ({ title: String(e.title).trim(), from: dayOf(e.starts_at), to: dayOf(e.ends_at) || dayOf(e.starts_at), a: Date.parse(e.starts_at), b: Date.parse(e.ends_at || e.starts_at),
    users: (e.attendees || []).filter((x) => x && x.type === 'user').map((x) => String(x.id)), id: e.id, deal: ((e.links || []).find((l) => l.type === 'deal') || {}).id || null })).filter((e) => e.from);
  const names = (l) => [...new Set(l.map((e) => e.title))].join(' / ');
  const out = {}; const dealOf = (l) => { const d = [...new Set(l.map((e) => e.deal))]; return d.length === 1 && d[0] ? { dealId: d[0] } : {}; };
  for (const en of entries) {
    const direct = evs.find((e) => (en.refs || []).some((r) => r.type === 'event' && r.id === e.id));
    if (direct) { out[en.id] = { title: direct.title, sure: true, ...dealOf([direct]) }; continue; }
    const fits = (e) => Math.abs((e.b - e.a) / 1000 - (en.seconds || 0)) <= 180;
    const day = evs.filter((e) => e.from <= en.date && e.to >= en.date);
    const mine = (e) => e.users.includes(String(en.userId));
    const own = day.filter(mine); const pool = own.length ? own : day;
    const exact = pool.filter(fits);
    if (exact.length) { out[en.id] = { title: names(exact), sure: !!own.length, ...dealOf(exact) }; continue; }
    const before = evs.filter((e) => mine(e) && e.to < en.date && e.to >= back(en.date, LOOK_BACK)).sort((x, y) => y.a - x.a);
    const s = Date.parse(en.startedAt || ''); const f = Date.parse(en.endedAt || '') || (s + (en.seconds || 0) * 1000);
    const later = before.filter(fits);
    // enkel als er die dag geen afspraak was: anders beslist de gebruiker
    if (!own.length && later.length) { out[en.id] = { title: later[0].title, sure: true, day: later[0].from, ...dealOf([later[0]]), others: later.slice(1, 4).map((e) => ({ day: e.from, title: e.title })) }; continue; }
    const others = before.slice(0, 4).map((e) => ({ day: e.from, title: e.title, fits: fits(e) }));
    if (!pool.length) { if (others.length) out[en.id] = { title: null, sure: false, check: true, others }; continue; }
    const overlap = (e) => (Number.isNaN(s) ? 0 : Math.max(0, Math.min(e.b, f) - Math.max(e.a, s)));
    const best = Math.max(...pool.map(overlap));
    // meerdere afspraken op één dag: die met de meeste overlapping in uren; helpt dat niet, dan allemaal
    const pick = pool.length > 1 && best > 0 ? pool.filter((e) => overlap(e) === best) : pool;
    // een afspraak over meerdere dagen heeft geen dagduur om mee te vergelijken
    out[en.id] = { title: names(pick), sure: !!own.length, ...dealOf(pick), ...(pick.every((e) => e.from === e.to) ? { check: true, others } : {}) };
  }
  return out;
}

class EntryTitles {
  constructor({ client, pool }) { this.client = client; this.pool = pool; this._cache = new Map(); }

  async _events(type, id, since) {
    const walk = async (filter) => {
      const all = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const body = { page: { size: 100, number: page }, sort: [{ field: 'starts_at', order: 'desc' }] }; if (filter) body.filter = filter;
        const items = ((await this.client.call('events.list', body)) || {}).data || []; // eslint-disable-line no-await-in-loop
        all.push(...items);
        if (filter && items.length && !items.some(customerOf(id))) return null; // klantfilter niet toegepast
        const last = items[items.length - 1];
        if (items.length < 100 || (last.starts_at && dayOf(last.starts_at) < since)) break; // since = eerste registratie min LOOK_BACK
      }
      return all;
    };
    let evs = null;
    try { evs = await walk({ link: { type, id } }); } catch (e) { if (e.status === 429) throw e; }
    if (!evs || !evs.length) evs = await walk(null);
    return evs.filter(customerOf(id));
  }

  /** all: ook de al toegewezen registraties (om na te kijken). */
  async forCustomer(customerId, { all = false } = {}) {
    const rows = (await this.pool.query(`SELECT id, user_id, started_on::text AS started_on, started_at, ended_at, duration_seconds, refs FROM time_entries
      WHERE customer_id = $1 ${all ? '' : 'AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous'} ORDER BY started_on`, [customerId])).rows;
    if (!rows.length) return {};
    const since = back(rows[0].started_on, LOOK_BACK); let hit = this._cache.get(customerId);
    if (!hit || Date.now() - hit.at > KEEP_MS || hit.since > since) {
      const type = rows.flatMap((r) => r.refs || []).some((r) => r.id === customerId && r.type === 'company') ? 'company' : 'contact';
      hit = { at: Date.now(), since, events: await this._events(type, customerId, since) };
      this._cache.set(customerId, hit); if (this._cache.size > 50) this._cache.delete(this._cache.keys().next().value);
    }
    const iso = (v) => (v ? new Date(v).toISOString() : null);
    return matchTitles(rows.map((r) => ({ id: r.id, userId: r.user_id, date: r.started_on, startedAt: iso(r.started_at), endedAt: iso(r.ended_at), seconds: r.duration_seconds, refs: r.refs })), hit.events);
  }
}

module.exports = { EntryTitles, matchTitles };
