const assert = require('assert');
const { decide, BillingCheckService } = require('../src/billing/billingCheck');

const cust = { id: 'c', type: 'contact', name: 'An' }; const s = (x, ctx) => { const r = decide({ kind: 'afspraak', visitType: 'werk', report: true, customer: cust, day: '2027-01-10', ...x }, ctx); return r && r.state; };
assert.strictEqual(s({ report: false }), 'verslag'); assert.strictEqual(s({ report: false }, { exempt: 'Niet doorgegaan' }), 'vrij');
assert.strictEqual(s({ visitType: 'taak', customer: null }), null, 'taak zonder klant telt niet mee'); assert.strictEqual(s({ visitType: 'taak' }), 'taakklant');
assert.strictEqual(s({ visitType: 'bezoek' }), 'bezoek'); assert.strictEqual(s({ visitType: 'bezoek', customer: null }), 'klant'); assert.strictEqual(s({}), 'project'); assert.strictEqual(s({ customer: null }), 'klant'); assert.strictEqual(s({ kind: 'weg' }), 'weg');
assert.strictEqual(s({ visitType: 'bezoek', worked: true }), 'project', 'bezoek met werkbon is werk'); assert.strictEqual(s({ visitType: 'bezoek', worked: true }, { project: { mode: 'vast', closed: false } }), 'vast');
// interventies
assert.strictEqual(s({}, { intervention: { billing: 'garantie' } }), 'garantie'); assert.strictEqual(s({}, { intervention: { billing: 'betalend' } }), 'klaar'); assert.strictEqual(s({}, { intervention: { billing: 'te_bepalen' } }), 'interventie');
assert.strictEqual(s({}, { intervention: { billing: 'betalend', invoice: { state: 'concept' } } }), 'concept');
// vaste prijs
const vast = { mode: 'vast', closed: true }; const bill = { state: 'ok', open: 0, drafts: 0, lastDate: '2027-01-12' };
assert.strictEqual(s({}, { project: { mode: 'vast', closed: false } }), 'vast'); assert.strictEqual(s({}, { project: vast, bill }), 'vast'); assert.strictEqual(s({}, { project: vast, bill: { ...bill, state: 'niets' } }), 'openvast');
assert.strictEqual(s({}, { project: vast, bill: { ...bill, state: 'deels', open: 100 } }), 'openvast'); assert.strictEqual(s({}, { project: vast, bill: { ...bill, lastDate: '2026-12-01' } }), 'extra', 'werk na de laatste factuur');
// regie
const reg = (mode, rows, materials = []) => s({}, { project: { mode, closed: false }, regie: { rows, materials } }); const f = { state: 'gefactureerd', number: '2027/1' };
assert.strictEqual(reg('volledig', []), 'uren'); assert.strictEqual(reg('volledig', [{ on: true, billed: false, hours: 2 }, { on: true, billed: true, hours: 1, invoice: f }]), 'klaar'); assert.strictEqual(reg('volledig', [{ on: true, billed: true, hours: 1, invoice: f }]), 'gefactureerd');
assert.strictEqual(reg('volledig', [{ on: true, billed: true, invoice: f }, { on: true, billed: true, invoice: { state: 'concept' } }]), 'concept'); assert.strictEqual(reg('volledig', [{ on: false, hours: 2 }]), 'uit'); assert.strictEqual(reg('bovenop', [{ on: false, hours: 2 }]), 'vast');
assert.strictEqual(reg('volledig', [{ on: true, billed: true, invoice: f }], [{ billed: false }]), 'klaar', 'materiaal vergeten');

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('BILLING CHECK TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const { AgendaService, TeamleaderAgendaSource } = require('../src/planning/agendaService'); const { AgendaCopy } = require('../src/planning/agendaCopy'); const { LedgerService } = require('../src/billing/ledgerService');
  const { TimeTrackingService } = require('../src/billing/timeTrackingService'); const { OpenWorkService } = require('../src/regie/openWorkService'); const { RegieProjectService } = require('../src/regie/regieProjectService');
  const ProjectsRepo = require('../src/db/repositories/projectsRepo'); const SE = require('../src/sync/syncEngine'); const SyncEngine = SE.SyncEngine || SE;
  const wipe = async () => { for (const q of ["DELETE FROM agenda_copy", "DELETE FROM settings WHERE key = 'agenda_copy_full'", "DELETE FROM billing_check_exempt", "DELETE FROM billing_check_weeks", "DELETE FROM work_ignored WHERE key LIKE '%bc-%'", "DELETE FROM agenda_event_project WHERE event_id LIKE 'bc-%'",
    "DELETE FROM regie_invoices WHERE invoice_id LIKE 'bc-%'", "DELETE FROM tl_invoices WHERE id LIKE 'bc-%'", "DELETE FROM work_orders WHERE customer_id = 'bc-c'", "DELETE FROM time_entries WHERE id LIKE 'bc-%'", "DELETE FROM agenda_tl_status WHERE event_id LIKE 'bc-%'",
    "DELETE FROM project_regie WHERE project_id IN (SELECT p.project_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE d.customer_id = 'bc-c')", "DELETE FROM deals WHERE customer_id = 'bc-c'"]) await pool.query(q); }; // eslint-disable-line no-await-in-loop
  await wipe();
  const ev = (id, day, x = {}) => ({ id: `bc-${id}`, title: x.title || 'Herstelling', starts_at: `${day}T08:00:00+00:00`, ends_at: `${day}T10:00:00+00:00`, attendees: [{ type: 'user', id: x.user || 'u1' }], links: x.links || [{ type: 'contact', id: 'bc-c' }] });
  let evs = [ev('late', '2027-02-01'), ev('order', '2027-01-06'), ev('none', '2027-01-05'), ev('gone', '2027-01-05', { title: 'Onderhoud', user: 'u2', links: [{ type: 'contact', id: 'bc-z' }] }), ev('task', '2027-01-05', { title: 'Overleg', links: [] }), ev('old', '2020-01-05')]; let calls = 0;
  const client = { listAll: async (e) => (e === 'users' ? [{ id: 'u1', first_name: 'Arne', last_name: 'A' }, { id: 'u2', first_name: 'Jef', last_name: 'B' }] : []), call: async (e, b) => { calls += 1;
    if (e === 'events.list') return { data: evs }; if (e === 'contacts.list') return { data: (b.filter.ids || []).map((id) => ({ id, first_name: 'Àn', last_name: id === 'bc-c' ? 'Keppens' : 'Ander' })) }; if (e === 'contacts.info') return { data: { first_name: 'Àn', last_name: 'Keppens' } }; return { data: { links: [] } }; } };
  const agenda = new AgendaService({ pool, source: new TeamleaderAgendaSource(client) }); const copy = new AgendaCopy({ pool, agenda }); agenda.copy = copy;
  const time = new TimeTrackingService({ client, pool, projectsApi: {} }); time.userList = async () => [{ id: 'u1', name: 'Arne A' }, { id: 'u2', name: 'Jef B' }];
  const projectsRepo = new ProjectsRepo(pool); const syncEngine = new SyncEngine({ dealsApi: {}, projectsApi: {}, dealsRepo: {}, projectsRepo, settingsRepo: { getPhaseAliases: async () => [] } });
  const openWork = new OpenWorkService({ pool, client, timeService: time, regieProjects: new RegieProjectService({ pool, projectsRepo, syncEngine, client }) });
  const check = new BillingCheckService({ pool, agenda, ledger: new LedgerService({ pool, client }), openWork, time });
  const now = new Date('2027-01-20T10:00:00Z'); const get = async (week = '2027-01-04') => check.overview({ week, now, fresh: true }); const row = (o, key) => o.rows.find((r) => r.key === key);

  assert.strictEqual((await get()).preparing, true, 'eerst moet de agenda ingelezen zijn');
  assert.deepStrictEqual([(await copy.run({ now })).full, (await copy.run()).skipped], [true, true]);
  // zoeken uit de kopie: zonder accenten, en zonder Teamleader
  calls = 0; let found = await agenda.search('an keppens'); assert.deepStrictEqual([found.items.map((i) => i.id).sort(), calls], [['bc-late', 'bc-none', 'bc-old', 'bc-order'], 0]); assert.strictEqual((await copy.search('100%')).length, 0);
  // opnieuw lezen: niets gewijzigd, en een verdwenen afspraak blijft gekend
  evs = evs.filter((e) => e.id !== 'bc-gone'); let r = await copy.run({ force: true, now: new Date('2027-01-07T10:00:00Z') }); assert.deepStrictEqual([r.changed, r.gone], [0, 1]);
  await pool.query("UPDATE agenda_copy SET gone_at = '2027-01-07' WHERE event_id = 'bc-gone'");
  evs = []; r = await copy.run({ force: true, now }); assert.strictEqual(r.gone, 0, 'leeg antwoord wist niets');

  const wo = async (event, day, hours) => (await pool.query("INSERT INTO work_orders (source, event_id, work_date, customer_id, customer_type, customer_name, text, hours, technicians, title) VALUES ('planning',$1,$2,'bc-c','contact','An','werk',$3,'Arne A','Herstelling') RETURNING id", [event, day, hours])).rows[0].id;
  const w1 = await wo('bc-order', '2027-01-06', 2); const w2 = await wo('bc-verdwenen', '2027-01-08', 1);
  await pool.query(`INSERT INTO time_entries (id, user_id, started_on, duration_seconds, description, customer_id, refs) VALUES ('bc-1','u1','2027-01-06',7200,'Werkbon','bc-c','[]'), ('bc-2','u2','2027-01-09',3600,'los werk','bc-c','[]'), ('bc-3','u2','2027-01-09',60,'Incoming - +3255','bc-c','[]'), ('bc-4','u9','2027-01-09',60,'x','bc-c','[]')`);
  let o = await check.overview({ week: '2027-01-04', now, fresh: true, excluded: ['u9'] });
  assert.deepStrictEqual(o.rows.map((x) => [x.key, x.state]).sort(), [['e:bc-gone', 'weg'], ['e:bc-none', 'verslag'], ['e:bc-order', 'project'], ['u:bc-2', 'project'], [`w:${w2}`, 'project']].sort()); assert.strictEqual(o.tasks.length, 1);
  await assert.rejects(check.closeWeek({ week: '2027-01-04', closed: true }, 'S', { now, excluded: ['u9'] }), /nog 5 punten/);

  // nieuw regieproject vanuit de regel: werkbon en uren gaan mee
  const p = await check.regie({ key: 'e:bc-order', title: 'Regie test', vat: 0.21 }, 'S'); assert.deepStrictEqual([p.workOrders, p.hours], [1, 1]);
  o = await get(); assert.deepStrictEqual([row(o, 'e:bc-order').state, row(o, 'e:bc-order').note], ['klaar', '2 u'], 'werkbon telt niet dubbel met de uren'); assert.ok(o.projects['bc-c'].some((x) => x.id === p.projectId));
  // gefactureerd: concept, dan geboekt; gewist = terug te factureren
  await pool.query("INSERT INTO regie_invoices (project_id, invoice_id, keys, amount_excl, created_at) VALUES ($1,'bc-i',$2,1,'2027-01-19')", [p.projectId, JSON.stringify(['u:bc-1'])]);
  await pool.query("INSERT INTO tl_invoices (id, status) VALUES ('bc-i','draft')"); assert.strictEqual(row(await get(), 'e:bc-order').state, 'concept');
  await pool.query("UPDATE tl_invoices SET status = 'outstanding', number = '2027/9' WHERE id = 'bc-i'"); assert.deepStrictEqual([row(await get(), 'e:bc-order').state, row(await get(), 'e:bc-order').note], ['gefactureerd', '2027/9']);
  const q2 = await openWork.create({ customerId: 'bc-c', customer: cust, title: 'Ander', vat: 0.21, stage: 'klaar' }, 'S'); await assert.rejects(check.link({ key: 'e:bc-order', projectId: q2.projectId }), (e) => e.status === 409, 'gefactureerd werk verhuist niet');
  await pool.query("DELETE FROM tl_invoices WHERE id = 'bc-i'"); assert.strictEqual(row(await get(), 'e:bc-order').state, 'klaar');
  await pool.query("DELETE FROM regie_invoices WHERE invoice_id = 'bc-i'"); await check.link({ key: 'e:bc-order', projectId: q2.projectId }); assert.strictEqual(row(await get(), 'e:bc-order').project.id, q2.projectId, 'werk verhuist naar het andere project');
  assert.strictEqual((await pool.query("SELECT manual_project_id AS p FROM time_entries WHERE id = 'bc-1'")).rows[0].p, q2.projectId);
  // redenen en week afsluiten
  await assert.rejects(check.exempt({ key: 'e:bc-none', reason: ' ' }), (e) => e.status === 400);
  for (const key of ['e:bc-none', 'e:bc-gone', 'u:bc-2', `w:${w2}`, 'e:bc-order']) await check.exempt({ key, reason: 'Niet doorgegaan' }, 'S'); // eslint-disable-line no-await-in-loop
  o = await check.overview({ week: '2027-01-04', now, fresh: true, excluded: ['u9'] }); assert.ok(o.rows.every((x) => x.state === 'vrij'), JSON.stringify(o.rows.map((x) => [x.key, x.state])));
  await check.closeWeek({ week: '2027-01-04', closed: true }, 'Steven', { now, excluded: ['u9'] }); assert.strictEqual((await get()).weeks.find((w) => w.week === '2027-01-04').closedBy, 'Steven');
  await check.exempt({ key: 'u:bc-2', reason: null }); assert.strictEqual((await get()).weeks.find((w) => w.week === '2027-01-04').todo > 0, true, 'na het afsluiten toch iets open');
  await assert.rejects(check.closeWeek({ week: '2026-12-14', closed: true }, 'S', { now }), /proefweek/);
  o = await check.overview({ now, fresh: true }); assert.ok(o.rows.every((x) => x.level !== 'ok' && x.endDate >= '2027-01-01'));
  void w1; await wipe(); await pool.end(); console.log('BILLING CHECK TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
