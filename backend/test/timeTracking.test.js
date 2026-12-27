const assert = require('assert');
const { TimeTrackingService } = require('../src/billing/timeTrackingService');

(async () => {
  const projects = [
    { project_id: 'P1', deal_id: 'D1', legacy_project_id: 'L1', closed: false, customer_id: 'C1', deal_closed_at: '2026-09-01', last_done: null },
    { project_id: 'P2', deal_id: 'D2', legacy_project_id: null, closed: false, customer_id: 'C2', deal_closed_at: '2026-09-01', last_done: null },
    { project_id: 'P3', deal_id: 'D3', legacy_project_id: null, closed: false, customer_id: 'C2', deal_closed_at: '2026-10-01', last_done: null },
    { project_id: 'P4', deal_id: 'D4', legacy_project_id: null, closed: true, customer_id: 'C4', deal_closed_at: '2026-05-01', last_done: '2026-06-30' },
    { project_id: 'P5', deal_id: 'D5', legacy_project_id: null, closed: true, customer_id: 'C5', deal_closed_at: '2026-05-01', last_done: null },
    { project_id: 'P6', deal_id: 'D6', legacy_project_id: null, closed: true, customer_id: 'C6', deal_closed_at: '2026-10-12', last_done: null },
    { project_id: 'P7', deal_id: 'D7', legacy_project_id: null, closed: false, customer_id: 'C6', deal_closed_at: '2026-10-10', last_done: null },
  ];
  const entries = [
    { id: 'e1', started_on: '2026-11-02', refs: [{ type: 'deal', id: 'D2' }, { type: 'contact', id: 'C2' }] }, // deal -> P2
    { id: 'e2', started_on: '2026-11-02', refs: [{ type: 'milestone', id: 'M1' }] },                           // fase oud project -> P1
    { id: 'e3', started_on: '2026-09-15', refs: [{ type: 'contact', id: 'C1' }] },                             // enkel klant, 1 project -> P1
    { id: 'e4', started_on: '2026-11-03', refs: [{ type: 'contact', id: 'C2' }] },                             // klant met 2 lopende -> toe te wijzen
    { id: 'e5', started_on: '2026-09-15', refs: [{ type: 'contact', id: 'C2' }] },                             // enkel P2 liep toen -> P2
    { id: 'e6', started_on: '2026-04-10', refs: [{ type: 'company', id: 'C4' }] },                             // vóór bestelling -> niets
    { id: 'e7', started_on: '2026-06-10', refs: [{ type: 'company', id: 'C4' }] },                             // tijdens (afgewerkt project) -> P4
  ];
  entries.push({ id: 'f1', started_on: '2026-06-10', refs: [{ type: 'contact', id: 'C5' }] }, { id: 'f2', started_on: '2026-12-20', refs: [{ type: 'contact', id: 'C5' }] },
    { id: 'f3', started_on: '2026-11-09', refs: [{ type: 'contact', id: 'C6' }] }, { id: 'f4', started_on: '2027-03-01', refs: [{ type: 'contact', id: 'C6' }] });
  const updates = new Map();
  const pool = {
    async query(sql, params) {
      if (/FROM projects p JOIN deals d ON d.deal_id = p.deal_id`?\s*$/m.test(sql) || /last_done\s+FROM projects p JOIN deals d/.test(sql.replace(/\s+/g, ' '))) return { rows: projects };
      if (/FROM time_milestone_projects/.test(sql)) return { rows: [] };
      if (/INTO time_milestone_projects/.test(sql)) return { rows: [] };
      if (/FROM time_entries WHERE manual_project_id IS NULL/.test(sql)) return { rows: entries.map((e) => ({ ...e, cur_project: null, cur_customer: null })) };
      if (/UPDATE time_entries SET project_id/.test(sql)) { updates.set(params[0], params[1]); return { rows: [] }; }
      throw new Error('onverwachte query: ' + sql.slice(0, 80));
    },
  };
  const svc = new TimeTrackingService({ client: {}, pool, projectsApi: { getLegacyProjectIdForMilestone: async (id) => (id === 'M1' ? 'L1' : null) } });
  const r = await svc.resolveAll();
  assert.strictEqual(updates.get('e1'), 'P2');
  assert.strictEqual(updates.get('e2'), 'P1');
  assert.strictEqual(updates.get('e3'), 'P1');
  assert.strictEqual(updates.get('e4'), null, 'twee lopende projecten bij de klant = twijfel');
  assert.strictEqual(updates.get('e5'), 'P2');
  assert.strictEqual(updates.get('e6'), null, 'uren vóór de bestelling tellen niet');
  assert.strictEqual(updates.get('e7'), 'P4');
  assert.strictEqual(updates.get('f1'), 'P5', 'afgewerkt zonder afwerkdatum');
  assert.strictEqual(updates.get('f2'), null, 'meer dan 180 dagen na de bestelling');
  assert.strictEqual(updates.get('f3'), null, 'lopend + pas afgewerkt project: vragen');
  assert.strictEqual(updates.get('f4'), 'P7', 'lang na het afgewerkte project: het lopende');
  assert.strictEqual(r.unassigned, 2, 'enkel de twijfelgevallen');
  console.log('TIME TRACKING TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
