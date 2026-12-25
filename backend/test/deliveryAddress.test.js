const assert = require('assert');
const { DeliveryAddressService, parseChoice, withDelivery } = require('../src/billing/deliveryAddress');
const BillingService = require('../src/billing/billingService');

const HOME = { line_1: 'Kerkstraat 1', postal_code: '9660', city: 'Brakel', country: 'BE', area_level_two: { type: 'area_level_two', id: 'ovl' } };
const SITE_A = { line1: 'Dorp 5', postalCode: '9000', city: 'Gent' };
const SITE_B = { line1: 'Zeedijk 8', postalCode: '8400', city: 'Oostende' };

assert.strictEqual(parseChoice(null), null);
assert.deepStrictEqual(parseChoice({ same: true, line1: 'x' }), { same: true });
assert.deepStrictEqual(parseChoice(SITE_A).address, { line_1: 'Dorp 5', postal_code: '9000', city: 'Gent', country: 'BE' });
assert.throws(() => parseChoice({ line1: 'Dorp 5', city: 'Gent' }), (e) => e.status === 400);
// andere adressen blijven volledig staan, in aanvraagvorm
assert.deepStrictEqual(withDelivery([{ type: 'primary', address: HOME }, { type: 'invoicing', address: { ...HOME, addressee: 'Boekhouding' } }, { type: 'delivery', address: HOME }], parseChoice(SITE_A).address), [
  { type: 'primary', address: { line_1: 'Kerkstraat 1', postal_code: '9660', city: 'Brakel', country: 'BE', area_level_two_id: 'ovl' } },
  { type: 'invoicing', address: { line_1: 'Kerkstraat 1', postal_code: '9660', city: 'Brakel', country: 'BE', addressee: 'Boekhouding', area_level_two_id: 'ovl' } },
  { type: 'delivery', address: { line_1: 'Dorp 5', postal_code: '9000', city: 'Gent', country: 'BE' } }]);

function world() {
  const w = { addresses: [{ type: 'primary', address: HOME }], saved: new Map(), log: [], drafts: [], failUpdate: false, openDrafts: [] };
  w.client = { async call(ep, body) {
    w.log.push(ep);
    await new Promise((r) => setTimeout(r, 1));
    if (ep === 'contacts.info') return { data: { addresses: JSON.parse(JSON.stringify(w.addresses)) } };
    if (ep === 'contacts.update') { if (w.failUpdate) throw new Error('TL weigert'); w.addresses = body.addresses; return {}; }
    if (ep === 'invoices.info') return { data: { status: 'draft' } };
    throw new Error(ep);
  } };
  w.pool = { async query(sql, p) {
    if (/^SELECT \*/.test(sql)) return { rows: w.saved.has(p[0]) ? [w.saved.get(p[0])] : [] };
    if (/INSERT INTO project_delivery/.test(sql)) { w.saved.set(p[0], { ...(w.saved.get(p[0]) || {}), project_id: p[0], same_as_customer: p[1], line_1: p[2], postal_code: p[3], city: p[4], country: p[5] }); return { rows: [] }; }
    if (/^UPDATE project_delivery/.test(sql)) { Object.assign(w.saved.get(p[0]), { customer_id: p[2], applied_at: 1 }); return { rows: [] }; }
    if (/JOIN cockpit_invoices/.test(sql)) return { rows: w.openDrafts };
    if (/SELECT a\.line_1/.test(sql)) return { rows: [...w.saved.values()].filter((r) => (r.customer_id || 'c1') === p[0] && !r.same_as_customer && r.project_id !== p[1]).map((r) => ({ ...r, project_title: `Project ${r.project_id}` })) };
    if (/SELECT line_1/.test(sql)) return { rows: [...w.saved.values()].filter((r) => r.customer_id === p[0] && r.applied_at && !r.same_as_customer && r.project_id !== p[1]) };
    throw new Error(sql);
  } };
  w.svc = new DeliveryAddressService(w);
  w.draft = () => { const d = w.addresses.find((a) => a.type === 'delivery'); w.drafts.push(d ? d.address.line_1 : null); return w.drafts.length; };
  return w;
}
const customer = { type: 'contact', id: 'c1' };

(async () => {
  let w = world();
  // geen leveradres bij de klant -> vinkje "= facturatieadres" staat aan
  assert.deepStrictEqual(await w.svc.info('p1', customer), { customerAddress: 'Kerkstraat 1, 9660 Brakel', choice: { same: true } });
  await w.svc.save('p1', parseChoice(SITE_A)); await w.svc.save('p2', parseChoice(SITE_B)); await w.svc.save('p3', { same: true });
  // tegelijk: elk concept krijgt zijn eigen adres
  await Promise.all(['p1', 'p2', 'p3'].map((projectId) => w.svc.draftWith({ customer, projectId }, async () => { await new Promise((r) => setTimeout(r, 5)); return w.draft(); })));
  assert.deepStrictEqual(w.drafts, ['Dorp 5', 'Zeedijk 8', 'Kerkstraat 1']);
  assert.strictEqual(w.addresses.filter((a) => a.type === 'primary').length, 1);
  // zelfde adres opnieuw -> klantfiche niet nog eens aanpassen
  w.log = []; await w.svc.draftWith({ customer, projectId: 'p3' }, w.draft);
  assert.ok(!w.log.includes('contacts.update'));
  // adres van een ander project op de fiche: niet voorstellen, zonder keuze geen factuur
  await w.svc.draftWith({ customer, projectId: 'p1' }, w.draft);
  const i = await w.svc.info('p9', customer);
  assert.strictEqual(i.choice.address, null); assert.ok(/Dorp 5/.test(i.otherProject));
  // bekende adressen om uit te kiezen: elk één keer, zonder het klantadres en zonder dat van dit project zelf
  assert.deepStrictEqual(i.knownAddresses.map((k) => [k.address.line_1, k.source]), [['Dorp 5', 'Project p1'], ['Zeedijk 8', 'Project p2']]);
  assert.deepStrictEqual((await w.svc.info('p2', customer)).knownAddresses.map((k) => k.address.line_1), ['Dorp 5']);
  const n = w.drafts.length;
  await assert.rejects(() => w.svc.draftWith({ customer, projectId: 'p9' }, w.draft), /ander project/);
  assert.strictEqual(w.drafts.length, n);
  // losse bestelling: terug naar het klantadres
  await w.svc.draftWith({ customer, strict: false }, w.draft);
  assert.strictEqual(w.drafts.pop(), 'Kerkstraat 1');
  // Teamleader weigert het adres -> geen factuur
  w.failUpdate = true;
  await assert.rejects(() => w.svc.draftWith({ customer, projectId: 'p1' }, w.draft), /Leveradres kon niet/);
  w.failUpdate = false;
  // ander open concept met een ander adres -> waarschuwing
  w.openDrafts = [{ invoice_id: 'i2', label: 'Voorschot', line_1: 'Zeedijk 8', postal_code: '8400', city: 'Oostende', country: 'BE', project_title: 'Batterij' }];
  const r = await w.svc.draftWith({ customer, projectId: 'p1' }, w.draft);
  assert.ok(/Batterij/.test(r.warnings[0])); assert.strictEqual(r.deliveryAddress, 'Dorp 5, 9000 Gent');
  // manueel leveradres in Teamleader, nooit door de cockpit gezet: voorstellen en ongemoeid laten
  w = world(); w.addresses.push({ type: 'delivery', address: { line_1: 'Eigen 3', postal_code: '1000', city: 'Brussel', country: 'BE' } });
  assert.strictEqual((await w.svc.info('p1', customer)).choice.address.line_1, 'Eigen 3');
  assert.deepStrictEqual((await w.svc.info('p1', customer)).knownAddresses, [{ address: { line_1: 'Eigen 3', postal_code: '1000', city: 'Brussel', country: 'BE' }, source: 'klantfiche' }]);
  await w.svc.draftWith({ customer, projectId: 'p1' }, w.draft);
  assert.deepStrictEqual(w.drafts, ['Eigen 3']); assert.ok(!w.log.includes('contacts.update'));
  // ongeldige keuze wordt niet bewaard
  const b = new BillingService({ client: w.client, pool: w.pool, projectsRepo: {} });
  await assert.rejects(() => b.saveDeliveryChoice('p1', { line1: 'x' }), (e) => e.status === 400);
  assert.strictEqual(w.saved.size, 0);
  console.log('deliveryAddress.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
