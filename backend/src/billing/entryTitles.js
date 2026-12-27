/**
 * Titel van de werkbon bij een tijdsregistratie. Teamleader geeft bij de uren enkel "Werkbon"; de titel staat op de
 * afspraak waar de werkbon van gemaakt is (events.list). Koppeling: zelfde klant, zelfde dag, zelfde medewerker.
 */
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const dayOf = (iso) => { const t = Date.parse(iso || ''); return Number.isNaN(t) ? null : DAY.format(new Date(t)); };
const customerOf = (id) => (e) => (e.links || []).some((l) => (l.type === 'contact' || l.type === 'company') && l.id === id);
const MAX_PAGES = 40; const KEEP_MS = 10 * 60 * 1000;

/** Titels per registratie: { entryId: { title, sure } }. sure = false: de medewerker stond niet op die afspraak. Pure functie, getest. */
function matchTitles(entries, events) {
  const evs = (events || []).filter((e) => e && e.title && e.starts_at).map((e) => ({ title: String(e.title).trim(), from: dayOf(e.starts_at), to: dayOf(e.ends_at) || dayOf(e.starts_at), a: Date.parse(e.starts_at), b: Date.parse(e.ends_at || e.starts_at),
    users: (e.attendees || []).filter((x) => x && x.type === 'user').map((x) => String(x.id)), id: e.id }));
  const out = {};
  for (const en of entries) {
    const direct = evs.find((e) => (en.refs || []).some((r) => r.type === 'event' && r.id === e.id));
    if (direct) { out[en.id] = { title: direct.title, sure: true }; continue; }
    const day = evs.filter((e) => e.from && e.from <= en.date && e.to >= en.date);
    const own = day.filter((e) => e.users.includes(String(en.userId)));
    const pool = own.length ? own : day; if (!pool.length) continue;
    const s = Date.parse(en.startedAt || ''); const f = Date.parse(en.endedAt || '') || (s + (en.seconds || 0) * 1000);
    const overlap = (e) => (Number.isNaN(s) ? 0 : Math.max(0, Math.min(e.b, f) - Math.max(e.a, s)));
    const best = Math.max(...pool.map(overlap));
    // meerdere afspraken op één dag: die met de meeste overlapping in uren; helpt dat niet, dan allemaal
    const pick = pool.length > 1 && best > 0 ? pool.filter((e) => overlap(e) === best) : pool;
    out[en.id] = { title: [...new Set(pick.map((e) => e.title))].join(' / '), sure: !!own.length };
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
        if (items.length < 100 || (last.starts_at && dayOf(last.starts_at) < since)) break;
      }
      return all;
    };
    let evs = null;
    try { evs = await walk({ link: { type, id } }); } catch (e) { if (e.status === 429) throw e; }
    if (!evs || !evs.length) evs = await walk(null);
    return evs.filter(customerOf(id));
  }

  async forCustomer(customerId) {
    const rows = (await this.pool.query(`SELECT id, user_id, started_on::text AS started_on, started_at, ended_at, duration_seconds, refs FROM time_entries
      WHERE customer_id = $1 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous ORDER BY started_on`, [customerId])).rows;
    if (!rows.length) return {};
    const since = rows[0].started_on; let hit = this._cache.get(customerId);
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
