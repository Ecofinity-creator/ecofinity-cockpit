const assert = require('assert'); const fs = require('fs'); const path = require('path');
const { AssemblyService, calc } = require('../src/products/assemblyService');

(async () => {
  const I = (quantity, purchase, markup) => ({ quantity, purchase, markup }); const stop = [I(2, 4.1, 35), I(1, 0.9, 35), I(2, 1.6, 35), I(1, 1.9, 35), I(10, 0.85, 25)];
  const c = calc({ items: stop, hours: 0.75, rate: 65 }); assert.deepStrictEqual([c.purchase, c.material, c.labour, c.selling, c.complete], [22.7, 29.8, 48.75, 78.55, true]);
  assert.equal(calc({ items: [I(1, 100, 30)] }).selling, 130, '100 met 30% wordt 130'); assert.equal(calc({ items: [I(1, 100, 0)] }).complete, true, 'opslag 0 is geldig');
  assert.deepStrictEqual([calc({ items: [] }).complete, calc({ items: [I(1, null, 30)] }).complete, calc({ items: [I(1, 5, null)] }).complete], [false, false, false]);
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/ecofinity-cockpit.html'), 'utf8'); const ui = new Function(`${/function smCalc\(items, hours, rate\)\{[\s\S]*?\n\}/.exec(html)[0]}; return smCalc;`)(); // eslint-disable-line no-new-func
  for (const [items, h, r] of [[stop, 0.75, 65], [[I(3, 0.335, 12.5), I(7, 1.005, 33.33)], 1.333, 57.5], [[I(1, null, 3), I(2, 3, null)], 0, 65]]) assert.deepStrictEqual(ui(items, h, r), calc({ items, hours: h, rate: r }), 'scherm en server rekenen hetzelfde');

  if (!process.env.TEST_DATABASE_URL) { console.log('ASSEMBLIES OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const wipe = () => pool.query("DELETE FROM assembly_versions; DELETE FROM assemblies; DELETE FROM priced_products; DELETE FROM product_groups; DELETE FROM settings WHERE key = 'samenstellingen'"); await wipe();
  const id = (n) => `aaaaaaaa-0000-0000-0000-00000000000${n}`; const E = (amount) => (amount == null ? null : { amount, currency: 'EUR' });
  const tl = new Map([[id(1), { id: id(1), code: 'ST', name: 'Stopcontact', purchase_price: E(4), unit: { id: 'u' } }], [id(2), { id: id(2), code: 'KB', name: 'Kabel', purchase_price: E(1) }], [id(3), { id: id(3), code: 'X', name: 'Zonder prijs', purchase_price: null }]]);
  const writes = []; let odd = false; let fail = null;
  const client = { async call(ep, b) {
    if (ep === 'products.info') { if (!tl.has(b.id)) throw Object.assign(new Error('weg'), { status: 404 }); return { data: JSON.parse(JSON.stringify(tl.get(b.id))) }; }
    if (ep === 'products.list') return { data: [...tl.values()].filter((p) => `${p.name} ${p.code}`.toLowerCase().includes(b.filter.term.toLowerCase())) };
    if (ep === 'unitsOfMeasure.list') return { data: [{ id: 'u', name: 'stuk' }] };
    if (ep === 'products.add' || ep === 'products.update') { writes.push([ep, b]); if (fail) throw fail; const k = b.id || id(9); tl.set(k, { ...(tl.get(k) || {}), ...b, id: k, ...(odd ? { selling_price: null } : {}) }); return ep === 'products.add' ? { data: { type: 'product', id: k } } : null; }
    throw new Error(ep); } };
  const s = new AssemblyService({ pool, client, billing: { _taxRates: async () => [{ department: { id: 'dep' } }], _ledgerCategoryId: async (d) => `cat-${d}` } });
  await assert.rejects(s.saveGroup({ name: 'A', markup: 'x' }), (e) => e.status === 400); await s.saveGroup({ name: 'Schakel', markup: '30' }); let o = await s.saveGroup({ name: 'Kabel', markup: '12,5' }); const [kab, sch] = o.groups; assert.equal(kab.markup, 12.5); await assert.rejects(s.saveGroup({ name: 'kabel', markup: 1 }), (e) => e.status === 409);
  assert.equal(o.settings.hourlyRate, 65); assert.equal((await s.saveSettings({ hourlyRate: '60' })).settings.hourlyRate, 60);
  // toeslag regie en uurtarief laten elkaar met rust
  assert.equal(o.settings.regiePct, 10); assert.deepEqual((await s.saveSettings({ regiePct: '12,5' })).settings, { hourlyRate: 60, regiePct: 12.5 }); assert.equal((await s.saveSettings({ regiePct: 0 })).settings.regiePct, 0); await assert.rejects(s.saveSettings({ regiePct: '' }), /toeslag/); await assert.rejects(s.saveSettings({}), /uurtarief/); await s.saveSettings({ regiePct: 10 });
  for (const n of [1, 2, 3]) await s.addProduct({ productId: id(n) }); await assert.rejects(s.addProduct({ productId: id(8) }), (e) => e.status === 404); // eslint-disable-line no-await-in-loop
  await s.setProduct({ productId: id(1), groupId: sch.id }); await assert.rejects(s.deleteGroup({ id: sch.id }), (e) => e.status === 409);
  const base = { name: 'Dubbel', code: 'SAM-1', showItems: true, hours: '0,5', items: [{ productId: id(1), quantity: '2' }, { productId: id(2), quantity: '1,5' }] };
  for (const bad of [{ name: '' }, { code: '' }, { items: [] }, { items: [{ productId: id(1), quantity: 0 }] }, { items: [{ productId: id(1), quantity: 1 }, { productId: id(1), quantity: 1 }] }, { items: [{ productId: id(7), quantity: 1 }] }]) await assert.rejects(s.save({ ...base, ...bad }), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  o = await s.save(base, 'Steven'); const a = () => o.assemblies[0]; assert.equal(a().status, 'onvolledig'); await assert.rejects(s.push({ id: o.id, expected: {} }), /productgroep/); assert.equal(writes.length, 0);
  await s.setProduct({ productId: id(2), groupId: kab.id }); await s.setProduct({ productId: id(2), ownMarkup: '100' }); o = { id: o.id, ...(await s.overview()) };
  assert.deepStrictEqual([a().status, a().price.purchase, a().price.selling], ['nieuw', 9.5, 43.4]); // 2x4x1,3 + 1,5x1x2 + 0,5x60
  await assert.rejects(s.save({ ...base, code: 'sam-1' }), (e) => e.status === 409); const exp = () => ({ purchase: a().price.purchase, selling: a().price.selling });
  await assert.rejects(s.push({ id: a().id, expected: { purchase: 1, selling: 1 } }), /intussen gewijzigd/); await assert.rejects(s.push({ id: a().id }), /intussen gewijzigd/); assert.equal(writes.length, 0);
  fail = Object.assign(new Error('nee'), { status: 400 }); await assert.rejects(s.push({ id: a().id, expected: exp() }), (e) => e.status === 409); fail = null; assert.equal((await s.overview()).assemblies[0].inTeamleader, false); writes.length = 0;
  const two = await Promise.allSettled([s.push({ id: a().id, expected: exp() }, 'S'), s.push({ id: a().id, expected: exp() }, 'S')]); assert.deepStrictEqual(two.map((x) => x.status).sort(), ['fulfilled', 'rejected']); assert.equal(writes.length, 1, 'nooit twee artikelen');
  assert.deepStrictEqual(writes[0], ['products.add', { name: 'Dubbel', code: 'SAM-1', description: '- 2 stuk Stopcontact\n- 1,5 x Kabel', purchase_price: E(9.5), selling_price: E(43.4), product_category_id: 'cat-dep' }]);
  o = await s.overview(); assert.equal(a().status, 'ok'); assert.deepStrictEqual((await s.search('dubbel')).items, [], 'geen samenstelling in een samenstelling'); await assert.rejects(s.addProduct({ productId: id(9) }), (e) => e.status === 409);
  // de offerte volgt de versie van toen ze gemaakt werd
  const { assembliesOn } = require('../src/products/assemblyContent'); const Qt = (at, pid = id(9)) => ({ updated_at: at, grouped_lines: [{ line_items: [{ quantity: 1, product: { id: pid } }, { quantity: 1 }] }] });
  await pool.query("UPDATE assembly_versions SET pushed_at = '2027-01-10'"); await pool.query("INSERT INTO assembly_versions (assembly_id, tl_product_id, hours, items, pushed_at) VALUES ($1,$2,2,'[]','2027-03-01')", [a().id, id(9)]);
  const hrs = async (at) => (await assembliesOn(pool, Qt(at))).get(id(9)).hours; assert.deepStrictEqual([await hrs('2027-02-01T10:00:00+00:00'), await hrs('2027-04-01T10:00:00+00:00'), await hrs('2026-12-01T10:00:00+00:00'), await hrs(undefined)], [0.5, 2, 0.5, 2]);
  assert.deepStrictEqual((await assembliesOn(pool, Qt('2027-02-01'))).get(id(9)).items.map((i) => [i.quantity, i.unit, i.name]), [[2, 'stuk', 'Stopcontact'], [1.5, null, 'Kabel']]); assert.equal((await assembliesOn(pool, Qt(null, id(1)))).size, 0); assert.equal((await assembliesOn({ query: () => { throw new Error('mag niet'); } }, null)).size, 0);
  // aankoopprijs van een onderdeel wijzigt: melden, pas na akkoord naar Teamleader, op hetzelfde artikel
  tl.get(id(1)).purchase_price = E(5); await s.run(); assert.equal((await s.run()).skipped, true); o = await s.overview(); assert.deepStrictEqual([a().status, a().price.purchase, a().pushed.purchase], ['gewijzigd', 11.5, 9.5]); assert.equal(writes.length, 1);
  await s.push({ id: a().id, expected: exp() }); assert.deepStrictEqual([writes[1][0], writes[1][1].id, writes[1][1].purchase_price.amount], ['products.update', id(9), 11.5]); o = await s.overview(); assert.equal(a().status, 'ok');
  // prijs wijzigt tussen kijken en klikken
  tl.get(id(1)).purchase_price = E(50); await assert.rejects(s.push({ id: a().id, expected: exp() }), /intussen gewijzigd/); assert.equal(writes.length, 2); tl.get(id(1)).purchase_price = E(5); await s.refresh();
  odd = true; o = await s.overview(); assert.match((await s.push({ id: a().id, expected: exp() })).warning, /andere prijzen/); odd = false; o = await s.overview(); assert.equal(a().status, 'gewijzigd');
  tl.set(id(6), { id: id(6), code: 'sam-2', name: 'Bestaand' }); await s.save({ ...base, code: 'SAM-2' }); const b2 = (await s.overview()).assemblies.find((x) => x.code === 'SAM-2'); await assert.rejects(s.push({ id: b2.id, expected: b2.price }), /bestaat al een artikel/);
  tl.delete(id(9)); o = await s.overview(); const first = o.assemblies.find((x) => x.code === 'SAM-1'); await assert.rejects(s.push({ id: first.id, expected: first.price }), /gewist/); assert.equal((await s.overview()).assemblies.find((x) => x.code === 'SAM-1').status, 'nieuw');
  tl.delete(id(1)); await s.refresh(); assert.ok((await s.overview()).assemblies.every((x) => x.status === 'onvolledig'), 'gewist onderdeel');
  await s.remove({ id: first.id }); assert.equal((await s.overview()).assemblies.length, 1);
  await wipe(); await pool.end(); console.log('ASSEMBLIES OK');
})().catch((e) => { console.error(e); process.exit(1); });
