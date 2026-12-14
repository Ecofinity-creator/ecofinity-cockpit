const assert = require('assert');
const FinanceService = require('../src/billing/financeService'); const FS = FinanceService.FinanceService || FinanceService;

// draftList neemt de koppeling uit Teamleader mee
const y = FS.summarizeYear(2026, [], [{ id: 'i1', status: 'draft', invoice_date: '2026-06-26', total: { tax_exclusive: { amount: 100 } }, project: { type: 'project', id: 'leg-1' }, deal: { type: 'deal', id: 'd1' } }], null);
assert.equal(y.draftList[0].projectRef, 'leg-1');
assert.equal(y.draftList[0].dealRef, 'd1');

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('DRAFT CHECK TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM project_invoice_totals WHERE project_id LIKE 'fp%'; DELETE FROM projects WHERE project_id LIKE 'fp%'; DELETE FROM deals WHERE deal_id LIKE 'fd%';");
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at) VALUES ('fd1','Danny Cansse','WP','2026-03-01'),('fd2','Danny Cansse','Batterij','2026-03-22'),('fd3','Piet','X','2026-01-01')");
  await pool.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, legacy_project_id) VALUES
    ('fp1','fd1','Warmtepomp','06',FALSE,'leg-1'), ('fp2','fd2','Thuisbatterij','07',FALSE,NULL), ('fp3','fd3','Oud project','07',TRUE,'leg-3')`);
  await pool.query(`INSERT INTO project_invoice_totals (project_id, invoices) VALUES ('fp3', '[{"id":"i-closed","status":"draft"}]')`);
  const fs = new FS({ pool, client: null });
  const open = { fp1: { invoices: [{ id: 'i-ok', status: 'draft' }] } };
  const diag = await fs.diagnoseDrafts([
    { id: 'i-ok' }, // al gekoppeld
    { id: 'i-stale', projectRef: 'leg-1' }, // hangt aan lopend project, lijst verouderd
    { id: 'i-closed' }, // in de lijst van een afgesloten project
    { id: 'i-unknown', projectRef: 'leg-x' },
    { id: 'i-deal', dealRef: 'fd2' }, // deal van project zonder koppeling met de projectmodule
    { id: 'i-none' },
  ], open);
  assert.equal(diag['i-ok'], undefined);
  assert.equal(diag['i-stale'].linkedProjectId, 'fp1');
  assert.match(diag['i-closed'].reason, /Oud project.*afgesloten/);
  assert.match(diag['i-unknown'].reason, /niet in de cockpit/);
  assert.match(diag['i-deal'].reason, /Thuisbatterij.*niet gekoppeld aan de Teamleader-projectmodule/);
  assert.equal(diag['i-none'], undefined);
  assert.equal((await pool.query("SELECT 1 FROM project_invoice_totals WHERE project_id = 'fp1'")).rows.length, 0, 'verouderde lijst opnieuw ophalen');
  await pool.end();
  console.log('DRAFT CHECK TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
