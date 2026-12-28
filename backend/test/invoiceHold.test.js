const assert = require('assert');
const { InvoiceHoldService, holdOf, holdBlocks, passedInstallments, validateHold } = require('../src/billing/invoiceHoldService');

// schijven waarvan de fase voorbij is
assert.deepStrictEqual(passedInstallments('30/70', '01', false).map((i) => i.key), []);
assert.deepStrictEqual(passedInstallments('30/70', '02', false).map((i) => i.key), ['bestelling']);
assert.deepStrictEqual(passedInstallments('30/30/30/10', '05', false).map((i) => i.key), ['bestelling', 'levering']);
assert.deepStrictEqual(passedInstallments('30/30/30/10', '06', false).map((i) => i.key), ['bestelling', 'levering', 'plaatsing']);
assert.deepStrictEqual(passedInstallments('30/30/30/10', '06a', false).map((i) => i.key), ['bestelling', 'levering', 'plaatsing', 'afwerking']);
assert.deepStrictEqual(passedInstallments('30/70', '07', true).map((i) => i.key), ['bestelling', 'afwerking']);
assert.throws(() => validateHold({ until: '2027-01-15' }), /reden/);
assert.throws(() => validateHold({ reason: 'lening' }), /tot wanneer/);

// lopend uitstel houdt de factuur tegen, tenzij bewust aangevinkt; verlopen of geen uitstel niet
const heldRow = { invoice_hold_until: '2999-01-07', invoice_hold_reason: 'nieuw boekjaar', invoice_hold_by: 'Steven' };
assert.deepStrictEqual(holdOf(heldRow), { until: '2999-01-07', reason: 'nieuw boekjaar', by: 'Steven', expired: false });
assert.strictEqual(holdBlocks(heldRow), 'facturatie uitgesteld tot 07/01/2999 (nieuw boekjaar)');
assert.strictEqual(holdBlocks(heldRow, true), null);
assert.strictEqual(holdBlocks({ invoice_hold_until: new Date(2020, 0, 1) }), null);
assert.strictEqual(holdOf({}), null); assert.strictEqual(holdBlocks(null), null);

(async () => {
  const q = [];
  const rows = { p1: { project_id: 'p1', deal_id: 'd1', local_only: true, billing_scheme: '30/70', current_phase_code: '02', cockpit_phase_code: null, closed: false } };
  const pool = { async query(sql, p) {
    q.push([sql, p]);
    if (/FROM cockpit_invoices/.test(sql)) return { rows: [] };
    if (/invoice_hold_until <= \$1/.test(sql)) return { rows: [
      { project_id: 'p1', project_title: 'Zonnepanelen', invoice_hold_until: '2026-12-01', invoice_hold_reason: 'wacht op lening', invoice_hold_by: 'Steven dG', invoice_hold_email: 'steven@ecofinity.eu', customer: 'Mehmet Tozlu' },
      { project_id: 'p2', project_title: 'Batterij', invoice_hold_until: '2026-12-01', invoice_hold_reason: 'wacht op lening', invoice_hold_by: 'Steven dG', invoice_hold_email: 'steven@ecofinity.eu', customer: 'Mehmet Tozlu' }] };
    if (/UPDATE projects SET invoice_hold_until = \$2/.test(sql)) return { rows: p[0].map((id) => ({ project_id: id })) };
    return { rows: [] };
  } };
  const sent = [];
  const created = []; const included = [];
  const holds = new InvoiceHoldService({
    pool, projectsRepo: { getProjectRow: async (id) => rows[id] || null },
    billing: { coverage: async () => ({ covered: new Map(), unclear: [] }), createDraft: async (id, phase, a, o) => { included.push(o.include); created.push([id, phase, a]); return { created: true, installment: { label: 'Voorschot' } }; } },
    mailService: { configured: true, mailer: { send: async (m) => { sent.push(m); } } },
  });
  const r = await holds.set(['p1', 'p2', 'p1'], { until: '2027-01-15', reason: 'Wacht op goedkeuring verbouwlening' }, { name: 'Steven dG', email: 'steven@ecofinity.eu' });
  assert.deepStrictEqual(r.projectIds, ['p1', 'p2']);
  const up = q.find(([s]) => /UPDATE projects SET invoice_hold_until = \$2/.test(s))[1];
  assert.deepStrictEqual(up.slice(1), ['2027-01-15', 'Wacht op goedkeuring verbouwlening', 'Steven dG', 'steven@ecofinity.eu']);
  // project staat in fase 02 -> voorschot (fase 01) staat nog open
  const pend = await holds.pending('p1');
  assert.deepStrictEqual(pend.items.map((i) => i.key), ['bestelling']);
  await holds.createNow('p1', '01', { name: 'Steven dG' });
  assert.deepStrictEqual(created, [['p1', '01', 'Steven dG']]);
  assert.deepStrictEqual(included, [[]]);
  const checked = []; holds.billing._releaseIfDeletedInTeamleader = async (id, key) => { checked.push([id, key]); };
  await holds.pending('p1'); assert.deepStrictEqual(checked, [['p1', 'bestelling']], 'gewiste facturen worden nagekeken'); delete holds.billing._releaseIfDeletedInTeamleader;
  await assert.rejects(() => holds.createNow('p1', '06', {}), /niet \(meer\) open/);
  // leveradres: ook zonder openstaande schijf op de projectpagina, en vooraf te bewaren
  rows.p3 = { project_id: 'p3', deal_id: 'd3', local_only: true, billing_scheme: '30/70', current_phase_code: '01', cockpit_phase_code: null, closed: false };
  const savedAddr = [];
  holds.billing.deliveryInfo = async () => ({ choice: { same: true } });
  holds.billing.saveDeliveryChoice = async (id, input, a) => { savedAddr.push([id, input, a]); };
  const p3 = await holds.pendingWithAddress('p3');
  assert.deepStrictEqual(p3.items, []); assert.deepStrictEqual(p3.deliveryAddress, { choice: { same: true } });
  await holds.saveAddress('p3', { same: true }, { name: 'Steven dG' });
  assert.deepStrictEqual(savedAddr, [['p3', { same: true }, 'Steven dG']]);
  await assert.rejects(() => holds.saveAddress('nope', { same: true }, {}), /niet gevonden/);
  // uitvoering afgewerkt: slotfactuur kan vanop de projectpagina, zonder eerst door te schuiven
  rows.p4 = { project_id: 'p4', deal_id: 'd4', local_only: true, billing_scheme: '30/70', current_phase_code: '06', cockpit_phase_code: null, closed: false };
  assert.deepStrictEqual((await holds.pending('p4')).items.map((i) => i.key), ['bestelling']);
  assert.deepStrictEqual((await holds.pendingWithAddress('p4')).items.map((i) => [i.key, !!i.early]), [['bestelling', false], ['afwerking', true]]);
  await holds.createNow('p4', '06', { name: 'Steven dG' }); assert.deepStrictEqual(created.at(-1), ['p4', '06', 'Steven dG']);
  holds.billing.regie = { state: async () => ({ mode: 'volledig' }) }; assert.deepStrictEqual((await holds.pendingWithAddress('p4')).items, [], 'regie heeft haar eigen knop'); delete holds.billing.regie;
  // herinnering: één mail per ingever, met beide projecten
  const due = await holds.runDue();
  assert.strictEqual(due.sent, 1);
  assert.deepStrictEqual(sent[0].to, ['steven@ecofinity.eu']);
  assert.ok(/Mehmet Tozlu/.test(sent[0].subject) && /Batterij/.test(sent[0].html) && /wacht op lening/.test(sent[0].html));
  assert.ok(q.some(([s, p]) => /invoice_hold_reminded_at = now\(\)/.test(s) && p[0].length === 2));
  // doorschuiven met een verouderd scherm (vinkje aan): fase schuift door, maar geen factuur zolang het uitstel loopt
  const drafts = []; const phaseDone = [];
  const held = { ...heldRow, cockpit_managed: true, local_only: true, current_phase_code: '01', closed: false, deal_id: 'd1' };
  const app = require('express')();
  app.use('/', require('../src/api/phaseAdvanceRoutes')({
    allowedOrigins: ['https://cockpit.test'], pool: { query: async () => ({ rows: [] }) }, settingsRepo: {}, projectsApi: {}, dealsApi: {}, client: {},
    syncEngine: { syncOneDeal: async () => {} },
    projectsRepo: { getProjectRow: async () => held, getLegacyProjectId: async () => null, setLocalPhaseDone: async (id) => { phaseDone.push(id); } },
    billing: { createDraft: async (id) => { drafts.push(id); return { created: true, installment: { label: 'Voorschot' } }; }, deliveryInfo: async () => ({}),
      preview: async () => ({ installment: { key: 'bestelling', label: 'Voorschot' }, blocked: null }) },
  }));
  const srv = app.listen(0); const url = `http://127.0.0.1:${srv.address().port}/ck-1`;
  const move = (extra) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://cockpit.test' },
    body: JSON.stringify({ fromPhaseCode: '01', confirm: true, invoice: true, ...extra }) }).then((x) => x.json());
  try {
    const pv = await fetch(`${url}/invoice-preview?fromPhaseCode=01`, { headers: { Origin: 'https://cockpit.test' } }).then((x) => x.json());
    assert.strictEqual(pv.invoiceHold.until, '2999-01-07');
    const stale = await move({});
    assert.strictEqual(stale.ok, true, JSON.stringify(stale)); assert.strictEqual(stale.invoice.created, false); assert.ok(/uitgesteld tot/.test(stale.invoice.reason));
    assert.deepStrictEqual([phaseDone.length, drafts.length], [1, 0]);
    await move({ invoiceDespiteHold: true });
    assert.strictEqual(drafts.length, 1);
  } finally { srv.close(); }
  console.log('invoiceHold.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
