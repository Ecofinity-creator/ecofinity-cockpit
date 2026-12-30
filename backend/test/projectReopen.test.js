// Fase terugzetten naar "In uitvoering", afgesloten project heropenen, en facturatiecontrole bij het afsluiten.
const assert = require('assert');
const { ProjectReopener } = require('../src/phases/projectReopener');
const { ProjectCloser } = require('../src/phases/projectCloser');
const { LedgerService } = require('../src/billing/ledgerService');

(async () => {
  // ---- facturatiestand van een bestelling
  const S = (w) => LedgerService.billingState({ ok: '2026-11-29', amount: 1000, lines: [], ...w }); const rest = (excl) => ({ rest: true, excl, color: 'oranje' });
  assert.equal(S({ lines: [rest(1000)] }).state, 'niets'); assert.equal(S({ amount: null }).state, 'niets', 'regie zonder factuur');
  assert.deepStrictEqual(S({ lines: [{ excl: 300, number: '1' }, rest(700)] }), { state: 'deels', amount: 1000, open: 700, invoices: 1, drafts: 0 });
  assert.deepStrictEqual(S({ lines: [{ excl: 1000, color: 'blauw' }] }), { state: 'ok', amount: 1000, open: 0, invoices: 0, drafts: 1 });
  assert.equal(S({ lines: [rest(1000)], done: true }).state, 'ok'); assert.equal(S({ ok: '2021-01-01' }).state, 'ok', 'van voor de periode: niet te beoordelen');

  // ---- afsluiten: niets gefactureerd -> eerst bevestigen; nakijken mislukt -> niet tegenhouden
  const mk = (ledger) => { const calls = []; return { calls, c: new ProjectCloser({ ledger, client: { listAll: async () => [], call: async (ep, b) => { calls.push(ep); return { data: { status: 'active', ...b } }; } },
    dealsApi: { getDeal: async () => ({ id: 'd', status: 'won' }) }, projectsRepo: { getProjectRow: async () => ({ project_id: 'p', deal_id: 'd', current_phase_code: '07', legacy_project_id: 'L' }) }, pool: { query: async () => ({ rows: [] }) } }) }; };
  let t = mk({ dealStatus: async () => ({ state: 'niets', open: 3554 }) });
  assert.equal((await t.c.preview('p')).billing.state, 'niets'); await assert.rejects(t.c.close('p'), (e) => e.status === 409 && /nog niets gefactureerd/.test(e.message)); assert.equal(t.calls.length, 0, 'niets naar Teamleader');
  assert.equal((await t.c.close('p', { ackBilling: true })).ok, true);
  t = mk({ dealStatus: async () => { throw new Error('traag'); } }); assert.equal((await t.c.preview('p')).billingError, 'traag'); assert.equal((await t.c.close('p')).ok, true);

  if (!process.env.TEST_DATABASE_URL) { console.log('PROJECT REOPEN TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const ProjectsRepo = require('../src/db/repositories/projectsRepo'); const SE = require('../src/sync/syncEngine'); const SyncEngine = SE.SyncEngine || SE; const { PHASES } = require('../src/phases/phaseModel');
  for (const q of ["DELETE FROM project_phase_history WHERE project_id LIKE 'ro-%'", "DELETE FROM local_phase_done WHERE project_id LIKE 'ro-%'", "DELETE FROM phase_writes WHERE project_id LIKE 'ro-%'", "DELETE FROM projects WHERE project_id LIKE 'ro-%'", "DELETE FROM deals WHERE deal_id LIKE 'ro-%'"]) await pool.query(q);
  const main = PHASES.filter((p) => !p.optional);
  const add = async (id, code, x = {}) => {
    await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at) VALUES ($1,'Klant','PV','2026-11-29')", [`ro-d${id}`]);
    await pool.query('INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, legacy_project_id, local_only, cockpit_managed) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)', [`ro-${id}`, `ro-d${id}`, 'PV', code, !!x.closed, x.legacy || null, !!x.local]);
    for (const p of main) await pool.query('INSERT INTO project_phase_history (project_id, phase_code, done, entered_at) VALUES ($1,$2,$3,now() - interval \'20 days\')', [`ro-${id}`, p.code, (x.done || []).includes(p.code)]);
  };
  const milestones = main.map((p) => ({ id: `ms${p.code}`, title: p.label, closed: p.code < '06' })); const opened = [];
  const client = { call: async (ep, b) => { if (ep === 'milestones.open') { opened.push(b.id); milestones.find((m) => m.id === b.id).closed = false; } return { data: {} }; } };
  const projectsApi = { listLegacyPhases: async () => milestones.map((m) => ({ ...m })) }; const settingsRepo = { getPhaseAliases: async () => [] };
  const projectsRepo = new ProjectsRepo(pool); const dealsApi = { getDeal: async (id) => ({ id, status: 'won', quotations: [] }) };
  const syncEngine = new SyncEngine({ dealsApi, projectsApi, dealsRepo: { upsertDeal: async () => {} }, projectsRepo, settingsRepo });
  const ro = new ProjectReopener({ client, dealsApi, projectsApi, projectsRepo, settingsRepo, syncEngine, pool, ledger: { dealStatus: async () => ({ state: 'niets', open: 3554 }) } }); const row = (id) => projectsRepo.getProjectRow(`ro-${id}`);

  // Teamleader beheert de fasen: enkel "Uitvoering ingepland" gaat terug open
  await add('a', '06', { legacy: 'LA', done: ['01', '02', '03', '04', '05'] }); assert.equal((await ro.backToExecution(await row('a'), 'S')).current_phase_code, '05'); assert.deepStrictEqual(opened, ['ms05']);
  await assert.rejects(ro.backToExecution(await row('a'), 'S'), (e) => e.status === 409);
  // cockpit-project
  await add('b', '06', { local: true }); for (const c of ['01', '02', '03', '04', '05']) await projectsRepo.setLocalPhaseDone('ro-b', c, 'x');
  assert.equal((await ro.backToExecution(await row('b'), 'S')).current_phase_code, '05'); assert.equal(opened.length, 1);
  await projectsRepo.setCockpitPhase('ro-b', '06a', 'x'); await pool.query("UPDATE projects SET current_phase_code = '06' WHERE project_id = 'ro-b'"); await assert.rejects(ro.backToExecution(await row('b'), 'S'), /keuring/);

  // heropenen (Yana Herremans): enkel fase 01 klaar, in Teamleader gesloten, niets gefactureerd -> voorstel "Bij bestelling"
  milestones.forEach((m) => { m.closed = true; }); await add('c', '07', { closed: true, legacy: 'LC', done: ['01'] });
  const pv = await ro.preview('ro-c'); assert.deepStrictEqual([pv.reached, pv.suggested, pv.closedInCockpit], ['02', '01', null]);
  const r = await ro.reopen('ro-c', { phaseCode: '01', author: 'S' }); assert.equal(r.currentPhaseCode, '01');
  let c = await row('c'); assert.deepStrictEqual([c.closed, c.local_only, c.current_phase_code, c.legacy_project_id], [false, true, '01', 'LC']);
  await syncEngine.syncByLegacyProjectId('LC'); assert.equal((await row('c')).closed, false, 'melding uit Teamleader sluit het project niet opnieuw'); assert.ok((await projectsRepo.listLocalDealIds()).has('ro-dc'));
  await projectsRepo.setLocalPhaseDone('ro-c', '01', 'S'); await syncEngine.syncByLegacyProjectId('LC'); c = await row('c'); assert.equal(c.current_phase_code, '02');
  await assert.rejects(ro.reopen('ro-c', { phaseCode: '01' }), (e) => e.status === 409); await assert.rejects(ro.reopen('ro-c', { phaseCode: '03b' }), (e) => e.status === 400);
  assert.ok(new Date((await pool.query("SELECT entered_at FROM project_phase_history WHERE project_id = 'ro-c' AND phase_code = '01'")).rows[0].entered_at) > Date.now() - 60000, 'dagen in fase beginnen opnieuw');
  // in Teamleader afgesloten terwijl het hier nog loopt (Els Peeters): zelfde stap gaat door als cockpit-project
  await add('e', '05', { legacy: 'LE', done: ['01', '02', '03', '04'] }); await projectsRepo.setCockpitPhase('ro-e', '05b', 'x', true);
  const express = require('express'); const app = express();
  app.use('/f', require('../src/api/phaseAdvanceRoutes')({ syncEngine, projectsApi, projectsRepo, settingsRepo, pool, allowedOrigins: [], billing: null, reopener: ro }));
  const srv = app.listen(0); const go = (id, from) => fetch(`http://127.0.0.1:${srv.address().port}/f/ro-${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromPhaseCode: from, confirm: true, author: 'S' }) }).then(async (x) => [x.status, await x.json()]);
  try {
    const [st, j] = await go('e', '05'); assert.equal(st, 200, JSON.stringify(j)); assert.deepStrictEqual([j.currentPhaseCode, j.closed, j.takenOver], ['06', false, true]);
    const e = await row('e'); assert.deepStrictEqual([e.local_only, e.closed, e.cockpit_phase_code], [true, false, null]); assert.ok(e.billing_scheme);
    await syncEngine.syncByLegacyProjectId('LE'); assert.equal((await row('e')).current_phase_code, '06', 'blijft op het bord');
    await add('f', '07', { closed: true, legacy: 'LF', done: ['01'] }); const [s2, j2] = await go('f', '05'); assert.equal(s2, 409); assert.match(j2.error, /Heropenen/);
  } finally { srv.close(); }
  for (const q of ["DELETE FROM local_phase_done WHERE project_id LIKE 'ro-%'", "DELETE FROM phase_writes WHERE project_id LIKE 'ro-%'", "DELETE FROM projects WHERE project_id LIKE 'ro-%'", "DELETE FROM deals WHERE deal_id LIKE 'ro-%'"]) await pool.query(q);
  await pool.end(); console.log('PROJECT REOPEN TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
