const assert = require('assert');
const { DraftLinks } = require('../src/billing/draftLinks');
const FinanceService = require('../src/billing/financeService');
const BillingService = require('../src/billing/billingService');

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('DRAFT LINKS TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const wipe = () => pool.query(`DELETE FROM invoice_project_links WHERE project_id LIKE 'lp%'; DELETE FROM cockpit_invoices WHERE project_id LIKE 'lp%';
    DELETE FROM project_invoice_totals WHERE project_id LIKE 'lp%'; DELETE FROM projects WHERE project_id LIKE 'lp%'; DELETE FROM deals WHERE deal_id LIKE 'ld%';`);
  await wipe();
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at, customer_id) VALUES ('ld1','Sam','WP','2026-03-01','c1'),('ld2','Sam','PV','2026-04-01','c1'),('ld3','Piet 100%','X','2026-01-01','c2'),('ld4','Sam','Oud','2025-01-01','c1')");
  await pool.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, legacy_project_id, local_only) VALUES
    ('lp1','ld1','Warmtepomp','06',FALSE,'leg-1',FALSE), ('lp2','ld2','Zonnepanelen','06',FALSE,NULL,TRUE), ('lp3','ld3','Los','06',FALSE,NULL,FALSE), ('lp4','ld4','Oud','07',TRUE,NULL,TRUE)`);
  const mk = (id, status = 'draft') => ({ id, status, invoice_date: '2026-10-01', total: { tax_exclusive: { amount: 100 }, tax_inclusive: { amount: 106 } }, invoicee: { name: 'Sam', customer: { type: 'contact', id: 'c1' } }, grouped_lines: [] });
  const inv = { i1: mk('i1'), i2: mk('i2'), i3: mk('i3', 'outstanding'), i4: mk('i4'), i5: mk('i5') };
  const updates = []; let ignore = false;
  const client = { async call(ep, b) {
    if (ep === 'invoices.info') { if (!inv[b.id]) throw Object.assign(new Error('weg'), { status: 404 }); return { data: JSON.parse(JSON.stringify(inv[b.id])) }; }
    if (ep === 'invoices.update') { updates.push(b); if (!ignore) inv[b.id].project = { type: 'project', id: b.project_id }; return null; }
    if (ep === 'invoices.list') { const f = b.filter; return { data: Object.values(inv).filter((i) => (f.ids ? f.ids.includes(i.id) : f.project_id ? i.project && i.project.id === f.project_id : false)) }; }
    throw new Error(ep);
  } };
  const fs = new FinanceService({ client, pool });
  const dl = new DraftLinks({ client, pool, financeService: fs });

  // keuze: projecten van de klant (lopend eerst), of zoeken
  assert.deepEqual((await dl.candidates('i1')).projects.map((p) => p.projectId), ['lp2', 'lp1', 'lp4']);
  assert.deepEqual((await dl.candidates('i1', '100%')).projects.map((p) => [p.projectId, p.linkable]), [['lp3', false]]);

  // Teamleader-project: enkel project_id meesturen
  await dl.link('i1', 'lp1', 'Steven');
  assert.deepEqual(updates, [{ id: 'i1', project_id: 'leg-1' }]);
  assert.equal((await fs.projectTotals()).projects.lp1.draftsExcl, 100);

  // cockpitproject: koppeling in de cockpit, telt mee in totalen en in "al gefactureerd"
  await dl.link('i2', 'lp2', 'Steven');
  assert.equal(updates.length, 1);
  const tot = (await fs.projectTotals()).projects;
  assert.equal(tot.lp2.draftsExcl, 100);
  assert.deepEqual(await fs.diagnoseDrafts([{ id: 'i1' }, { id: 'i2' }], tot), {});
  const b = Object.assign(Object.create(BillingService.prototype), { client, pool });
  assert.deepEqual((await b.teamleaderInvoices({ project_id: 'lp2', deal_id: 'ld2', local_only: true })).map((i) => i.id), ['i2']);
  // verhangen: weg bij het vorige project
  await dl.link('i2', 'lp1');
  const t2 = (await fs.projectTotals()).projects;
  assert.equal(t2.lp2.draftsExcl, 0); assert.equal(t2.lp1.draftsExcl, 200);
  // afgesloten cockpitproject
  await dl.link('i5', 'lp4');
  assert.equal((await fs.diagnoseDrafts([{ id: 'i5' }], t2)).i5.closed, true);

  await assert.rejects(() => dl.link('i3', 'lp1'), /geboekt/);
  await assert.rejects(() => dl.link('weg', 'lp1'), /bestaat niet meer/);
  await assert.rejects(() => dl.link('i4', 'lp3'), /niet gekoppeld aan de projectmodule/);
  await pool.query("INSERT INTO cockpit_invoices (project_id, installment, invoice_id) VALUES ('lp2','bestelling','i4')");
  await assert.rejects(() => dl.link('i4', 'lp1'), /gemaakt voor het project "Zonnepanelen"/);
  await pool.query("DELETE FROM cockpit_invoices WHERE project_id = 'lp2'");
  ignore = true;
  await assert.rejects(() => dl.link('i4', 'lp1'), /niet overgenomen/);
  await wipe(); await pool.end();
  console.log('DRAFT LINKS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
