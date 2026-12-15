const assert = require('assert');
const { MaterialFicheService, cityOf, appLink } = require('../src/projects/materialFicheService');

assert.strictEqual(cityOf({ addresses: [{ type: 'invoicing', address: { city: 'Gent' } }, { type: 'primary', address: { city: 'Brakel' } }] }), 'Brakel');
assert.strictEqual(cityOf({ primary_address: { city: ' Zottegem ' } }), 'Zottegem');
assert.strictEqual(cityOf({ addresses: [{ type: 'delivery', address: { city: 'Ronse' } }] }), 'Ronse');
assert.strictEqual(cityOf(null), null);
const origins = ['https://ecofinity-creator.github.io'];
assert.strictEqual(appLink('https://ecofinity-creator.github.io/ecofinity-cockpit/app/', 'p-1', origins), 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/#/project/p-1');
assert.throws(() => appLink('https://evil.example/app/', 'p-1', origins), /hoort niet/);
assert.throws(() => appLink('https://ecofinity-creator.github.io/x/', 'p-1', origins), /hoort niet/);

(async () => {
  const logged = [];
  const pool = { query: async (sql, params) => {
    if (/FROM projects p JOIN deals/.test(sql)) return { rows: params[0] === 'p-1' ? [{ project_id: 'p-1', project_title: 'L/W warmtepomp', current_phase_code: '04', cockpit_phase_code: '03b', closed: false,
      deal_id: 'd-1', customer: 'Familie De Smet', deal_title: 'Offerte WP', priority_rank: 14, customer_tl_id: 'c-1', install_date: null, start_time: null }] : [] };
    if (/FROM material_fiche_prints/.test(sql)) return { rows: [{ n: logged.length, last: null }] };
    if (/INSERT INTO material_fiche_prints/.test(sql)) { logged.push(params); return { rows: [] }; }
    return { rows: [] };
  } };
  let calls = 0;
  const client = { call: async (ep, body) => {
    calls += 1;
    if (ep === 'deals.info') return { data: { reference: '2026/417', lead: { customer: { type: 'contact', id: 'c-1' } }, estimated_value: { amount: 9999 } } };
    if (ep === 'contacts.info') return { data: { addresses: [{ type: 'primary', address: { city: 'Brakel' } }] } };
    throw new Error('?');
  } };
  const qrcode = { toString: async (link) => `<svg data-link="${link}"></svg>` };
  const svc = new MaterialFicheService({ pool, client, qrcode, allowedOrigins: origins });
  const f = await svc.get('p-1', { appBase: 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/' });
  assert.strictEqual(f.customer, 'Familie De Smet');
  assert.strictEqual(f.city, 'Brakel');
  assert.strictEqual(f.dealRef, '2026/417');
  assert.strictEqual(f.priority, 14);
  assert.strictEqual(f.phase, 'Geleverd, wachten op OK');
  assert.ok(f.qr.includes('#/project/p-1'));
  assert.ok(!JSON.stringify(f).includes('9999')); // geen bedragen
  await svc.get('p-1');
  assert.strictEqual(calls, 2); // Teamleader-gegevens onthouden
  await assert.rejects(svc.get('nope'), /niet gevonden/);
  await assert.rejects(svc.get('bad id!'), /Ongeldig/);
  await svc.logPrint('p-1', 'Steven');
  assert.deepStrictEqual(logged[0], ['p-1', 'Steven']);
  console.log('materialFiche OK');
})().catch((e) => { console.error(e); process.exit(1); });
