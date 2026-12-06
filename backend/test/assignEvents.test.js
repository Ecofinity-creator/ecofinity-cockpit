const assert = require('assert');
const { assignEvents } = require('../src/sync/installationSync');
const { LmraService } = require('../src/safety/lmraService');

// klant met 3 lopende projecten (2 deals); afspraak gekoppeld aan deal D2 + klant
const evDeal = { id: 'e1', links: [{ type: 'deal', id: 'D2' }, { type: 'contact', id: 'C' }] };
let out = assignEvents([
  { project: { project_id: 'p1', deal_id: 'D1', phase: '04' }, ev: evDeal }, // oud project van dezelfde klant
  { project: { project_id: 'p2', deal_id: 'D2', phase: '05' }, ev: evDeal },
  { project: { project_id: 'p3', deal_id: 'D2', phase: '05' }, ev: evDeal }, // zelfde deal, 2e project
]);
assert.deepStrictEqual(out.map((x) => (x.ev ? x.ev.id : null)), [null, 'e1', 'e1']);

// afspraak enkel aan de klant: bij meerdere deals enkel het ingeplande project
const evCust = { id: 'e2', links: [{ type: 'contact', id: 'C' }] };
out = assignEvents([
  { project: { project_id: 'p1', deal_id: 'D1', phase: '04' }, ev: evCust },
  { project: { project_id: 'p2', deal_id: 'D2', phase: '05' }, ev: evCust },
]);
assert.deepStrictEqual(out.map((x) => (x.ev ? x.ev.id : null)), [null, 'e2']);
// één deal: gewoon houden
out = assignEvents([{ project: { project_id: 'p1', deal_id: 'D1', phase: '04' }, ev: evCust }]);
assert.strictEqual(out[0].ev.id, 'e2');

// --- Mijn werven ---
(async () => {
  const rows = [
    { project_id: 'p1', project_title: 'PV', deal_id: 'D1', customer: 'Jan', deal_title: 'PV', install_date: '2026-12-06', start_time: '08:00', team_label: null, user_ids: ['tl-tom'], user_names: 'Tom Tech', ap_date: null, ap_start: null },
    { project_id: 'p2', project_title: 'WP', deal_id: 'D2', customer: 'An', deal_title: 'WP', install_date: '2026-12-06', start_time: '09:00', team_label: 'Piet Plaats', user_ids: null, user_names: null, ap_date: null, ap_start: null },
    { project_id: 'p3', project_title: 'Airco', deal_id: 'D3', customer: 'Bo', deal_title: 'Airco', install_date: '2026-12-07', start_time: '08:00', team_label: 'Piet Plaats, Tom Tech', user_ids: null, user_names: null, ap_date: null, ap_start: null },
  ];
  const pool = { async query(sql) { if (/FROM settings/.test(sql)) return { rows: [] }; if (/FROM projects p JOIN deals d/.test(sql)) return { rows }; throw new Error(sql); } };
  const client = { async listAll() { return [{ id: 'tl-tom', first_name: 'Tom', last_name: 'Tech', email: 'tom@ecofinity.eu' }, { id: 'tl-piet', first_name: 'Piet', last_name: 'Plaats', email: 'piet@ecofinity.eu' }]; } };
  const svc = new LmraService({ pool, client });
  const r = await svc.projects({ user: { name: 'Tom', email: 'TOM@ecofinity.eu' } }); // naam in de app wijkt af, e-mail klopt
  assert.deepStrictEqual(r.mine.map((x) => x.projectId), ['p1', 'p3']);
  assert.deepStrictEqual(r.others.map((x) => x.projectId), ['p2']);
  const s = await svc.projects({ search: 'an', user: { name: 'Tom' } });
  assert.strictEqual(s.mine.length, 0);
  assert.strictEqual(s.others.length, 3);
  console.log('ASSIGN EVENTS + MIJN WERVEN TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
