const assert = require('assert');
const { pickEvent, InstallationSync, tlDateTime } = require('../src/sync/installationSync');
assert.equal(tlDateTime(Date.UTC(2026, 11, 1, 10, 55, 3, 456)), '2026-12-01T10:55:03+00:00');

const ev = (id, starts, links, title = 'Plaatsing') => ({ id, title, starts_at: starts, ends_at: starts.replace('T08', 'T16'), links });
const today = '2026-12-01';
const events = [
  ev('old', '2026-09-01T08:00:00+02:00', [{ type: 'contact', id: 'c1' }], 'Verkoopbezoek'),
  ev('cust', '2026-12-10T08:00:00+01:00', [{ type: 'contact', id: 'c1' }]),
  ev('deal', '2026-12-15T08:00:00+01:00', [{ type: 'deal', id: 'd1' }]),
  ev('other', '2026-12-05T08:00:00+01:00', [{ type: 'contact', id: 'c9' }]),
  ev('title', '2026-12-07T08:00:00+01:00', [], 'Installatie batterij Cédric Geerts'),
];
// deal-koppeling gaat voor
assert.equal(pickEvent(events, { dealId: 'd1', customerId: 'c1', closedAt: '2026-10-10', today }).id, 'deal');
// zonder deal-koppeling: klant; afspraak vóór de bestelling telt niet
assert.equal(pickEvent(events, { dealId: 'dX', customerId: 'c1', closedAt: '2026-10-10', today }).id, 'cust');
// enkel een oude afspraak vóór de bestelling -> niets
assert.equal(pickEvent([events[0]], { dealId: 'dX', customerId: 'c1', closedAt: '2026-10-10', today }), null);
// geen koppeling: klantnaam in de titel (zonder accenten/hoofdletters)
assert.equal(pickEvent(events, { dealId: 'dZ', customerId: 'cZ', customerName: 'Cedric GEERTS', closedAt: '2026-10-10', today }).id, 'title');
// verleden afspraak na bestelling als er niets meer komt
assert.equal(pickEvent([ev('p', '2026-11-20T08:00:00+01:00', [{ type: 'deal', id: 'd2' }])], { dealId: 'd2', closedAt: '2026-10-01', today }).id, 'p');

(async () => {
  const db = { inst: [] };
  const pool = { query: async (sql, p) => {
    if (/FROM projects p JOIN deals d/.test(sql)) return { rows: [{ project_id: 'P1', deal_id: 'd1', customer_tl_id: null, customer: 'Cédric Geerts', deal_closed_at: '2026-10-10' }, { project_id: 'P2', deal_id: 'd2', customer_tl_id: 'c2', customer: 'X', deal_closed_at: '2026-10-10' }] };
    if (/customer_tl_id IS NULL/.test(sql)) return { rows: [{ deal_id: 'd1' }] };
    if (/UPDATE deals SET customer_tl_id/.test(sql)) { db.cust = p; return { rows: [] }; }
    if (/SELECT deal_id, customer_tl_id/.test(sql)) return { rows: [{ deal_id: 'd1', customer_tl_id: 'c1' }, { deal_id: 'd2', customer_tl_id: 'c2' }] };
    if (/INSERT INTO project_installations/.test(sql)) { db.inst.push(p); return { rows: [] }; }
    if (/DELETE FROM project_installations/.test(sql)) { db.deleted = p[0]; return { rows: [] }; }
    return { rows: [] };
  } };
  const client = {
    call: async (ep) => (ep === 'deals.info' ? { data: { lead: { customer: { type: 'contact', id: 'c1' } } } } : { data: null }),
    listAll: async (res, opts) => {
      if (res === 'users') return [{ id: 'u1', first_name: 'Matthias', last_name: 'Lepez' }];
      assert.match(opts.filter.ends_after, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/); assert.match(opts.filter.starts_before, /\+00:00$/);
      return [{ id: 'e1', title: 'Plaatsing batterij', starts_at: '2026-12-10T08:00:00+01:00', ends_at: '2026-12-10T16:30:00+01:00', links: [{ type: 'contact', id: 'c1' }], attendees: [{ type: 'user', id: 'u1' }] }];
    },
  };
  const s = new InstallationSync({ client, pool });
  const r = await s.run();
  assert.equal(r.found, 1);
  assert.deepEqual(db.cust, ['d1', 'c1', 'contact']);
  assert.deepEqual(db.inst[0].slice(0, 7), ['P1', '2026-12-10', '08:00', '16:30', 'Matthias Lepez', 'e1', 'Plaatsing batterij']);
  assert.equal(db.deleted, 'P2', 'geen afspraak -> agendarij weg');
  console.log('INSTALLATION TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
