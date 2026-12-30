const assert = require('assert');
const { AgendaService, TeamleaderAgendaSource } = require('../src/planning/agendaService');
(async () => {
  const mk = (id, title, day, links = [], users = ['u1']) => ({ id, title, starts_at: `${day}T08:00:00+00:00`, ends_at: `${day}T09:00:00+00:00`, attendees: users.map((u) => ({ type: 'user', id: u })), links });
  const evs = [mk('a', 'Bezoek', '2020-01-10', [{ type: 'contact', id: 'c1' }]), mk('b', 'Plaatsing Keppens', '2099-01-10'), mk('c', 'Bezoek', '2099-01-05', [{ type: 'contact', id: 'c1' }]), mk('d', 'Iets anders', '2099-01-06', [{ type: 'contact', id: 'c9' }]), mk('p', 'Geheim Keppens', '2099-01-07', [], ['steven'])];
  const client = { call: async (ep, b) => {
    if (ep === 'contacts.list') return { data: b.filter.term ? [{ id: 'c1', first_name: 'Guy', last_name: 'Keppens' }] : [] };
    if (ep === 'events.list') return { data: evs }; // filter genegeerd: alles komt terug
    return { data: [] };
  } };
  const pool = { query: async (sql) => ({ rows: /agenda_local_events/.test(sql) ? [{ id: 5, title: 'Kleine klus', start_date: '2099-01-20', end_date: '2099-01-20', start_time: '08:00', end_time: '09:00', member_ids: [3], customer: { name: 'Guy Képpens' } }, { id: 6, title: 'Andere', start_date: '2099-01-21', end_date: '2099-01-21', member_ids: [3] }]
    : /agenda_event_extras/.test(sql) ? [{ tl_event_id: 'b', member_id: 4 }] : [] }) };
  const a = new AgendaService({ pool, source: new TeamleaderAgendaSource(client) });
  let r = await a.search('keppens');
  assert.deepStrictEqual(r.items.map((x) => x.id), ['c', 'p', 'b', 'L5', 'a'], 'komende eerst, dan voorbije; onverwante afspraken vallen weg');
  assert.deepStrictEqual(r.items.find((x) => x.id === 'b').userIds, ['u1', 'x4']); assert.strictEqual(r.items[0].customer, 'Guy Keppens'); assert.strictEqual(r.items.at(-1).past, true);
  a._viewerCtx = async () => ({ privateIds: new Set(['steven']), mine: [] });
  r = await a.search('keppens', { viewer: { role: 'user' } }); assert.ok(!r.items.some((x) => x.id === 'p'), 'afgeschermde agenda niet te vinden via zoeken');
  await assert.rejects(a.search('k'), (e) => e.status === 400);
  console.log('AGENDA SEARCH TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
