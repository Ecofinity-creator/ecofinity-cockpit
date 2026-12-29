const assert = require('assert');
const ExcelJS = require('exceljs');
const { parseExcel, excelLayer, compareExcel, offerNo } = require('../src/billing/ledgerImport');
const { buildLedger, cleanNumber } = require('../src/billing/ledger');

(async () => {
  assert.deepStrictEqual(['Offerte 2026/4113', 'Offerte,2025/12', 20210212, '4113', 'Annuleren', null].map(offerNo), ['4113', '12', '20210212', '4113', null, null]);
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Lopende projecten'); const D = (s) => new Date(`${s}T00:00:00Z`);
  const put = (y, o) => { for (const [k, v] of Object.entries(o)) ws.getCell(`${k}${y}`).value = v; };
  const fill = (a, argb) => { ws.getCell(a).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } }; }; const font = (a, f) => { ws.getCell(a).font = f; };
  put(2, { A: 'Project', B: 'Klant', C: 'Klantnr.', D: 'Offertenummer', E: 'Orderbevestiging', F: 'Omschrijving', G: 'Bedrag', I: 'Gefactureerd', L: 'Factuurnummer', M: 'Factuurdatum' });
  put(5, { B: 'Crappé Divine', D: 'Offerte 2025/2717', F: 'Zonnepanelen', G: 6034.49, H: '30% bij bestelling', I: { formula: '+G5*0.3', result: 1810.347 }, L: '2025/303', M: D('2025-06-24') });
  put(6, { B: 'Aangifte van werken 1Y1-X', F: 'Keuring PV voorzien', H: '70% na opstart' }); font('B6', { color: { argb: 'FFFF0000' } }); fill('I6', 'FFFFC000');
  put(8, { D: 'Offerte 2025/2718', F: 'Laadpunt', G: 1000, H: '100% na plaatsing', I: 1000, L: '2025/310', M: D('2025-07-01') }); // andere factuur in Teamleader van 900
  put(10, { D: 'Offerte 2025/2719', F: 'Airco', G: 2000, H: '30% bij bestelling', I: 600, L: '2025/3999', M: D('2025-07-02') }); // tikfout
  put(13, { B: 'De Smet', D: 'Offerte 2025/9', F: 'Batterij', G: 500 }); for (const a of ['D13', 'F13', 'G13']) font(a, { strike: true }); fill('I13', 'FFFFC000');
  put(14, { B: 'Peeters', F: 'Creditering', G: -90.5, I: -90.5, L: '2025/4', M: D('2025-08-01') }); font('L14', { color: { argb: 'FFFF0000' } });
  // 70% en verrekening op één factuur: het nummer staat enkel op de laatste rij
  put(16, { B: 'Vanbergen', D: 'Offerte 2026/2751', F: 'LW', G: 1000, H: '70% na opstart', I: 700 }); put(17, { F: 'Verrekeningen', G: -50, H: 'minwerk', I: -50, L: '2025/873', M: D('2025-07-01') });
  const x = await parseExcel(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.equal(x.lastNumber, '2025/3999'); assert.equal(x.items[0].state, 'oranje'); assert.deepStrictEqual(x.items[0].notes, ['Keuring PV voorzien']); assert.equal(x.invoices['2025/303'].excl, 1810.35);
  assert.deepStrictEqual([x.invoices['2025/873'].excl, x.invoices['2025/873'].labels], [650, ['70% na opstart', 'minwerk']]);
  assert.equal(x.invoices['C2025/4'].excl, -90.5); assert.equal(x.items.find((i) => i.offerText === '2025/9').cancelled, true); assert.deepStrictEqual(x.notes.map((n) => [n.customer, n.text]), [['Crappé Divine', 'Aangifte van werken 1Y1-X']]);
  await assert.rejects(parseExcel(Buffer.from('geen excel')), (e) => e.status === 400);
  const other = new ExcelJS.Workbook(); other.addWorksheet('x').getCell('A1').value = 'y'; await assert.rejects(parseExcel(Buffer.from(await other.xlsx.writeBuffer())), (e) => e.status === 400 && /kolommen/.test(e.message));

  const deal = (id, reference, total, title) => ({ dealId: id, projectId: `p${id}`, customerId: 'C', customer: 'Divine', title, orderedOn: '2025-06-20', total, taxes: [], reference, refs: [] });
  const inv = (id, number, excl, d, o = {}) => ({ id, kind: 'factuur', status: 'matched', number, excl, incl: excl, invoice_date: d, customer_id: 'C', customer_name: 'Divine', ...o });
  const deals = [deal('1', '2717', 6034.49, 'PV'), deal('2', '2718', 1000, 'Laadpunt'), deal('3', '2025/2719', 2000, 'Airco')];
  const tl = [inv('a', '2025 / 303', 1810.35, '2025-06-24'), inv('b', '2025 / 310', 900, '2025-07-01'), inv('c', '2025 / 399', 600, '2026-01-02'), inv('k', '2025/4', 90.5, '2025-08-01', { kind: 'creditnota', customer_id: 'P' })];
  const go = (edits = new Map(), t = tl) => { const r = buildLedger({ deals, invoices: t, edits, excel: excelLayer(x, t, cleanNumber) }); const w = {}; r.customers.forEach((c) => c.items.forEach((i) => { w[i.key] = i; })); return { ...r, w }; };
  // laag: losse factuur a hoort volgens de Excel bij offerte 2025/2717, met opmerking en rode nota; eigen aanpassing in de cockpit gaat voor
  const r = go(); assert.deepStrictEqual(r.w['d:1'].lines.map((l) => [l.label, l.number]), [['30% bij bestelling', '2025/303'], ['70% na opstart', null]]); assert.equal(r.w['d:1'].note, 'Keuring PV voorzien'); assert.equal(r.customers.find((c) => c.customerId === 'C').note, 'Aangifte van werken 1Y1-X');
  const e = go(new Map([['d:1', { note: 'zelf' }], ['i:a', { label: 'voorschot' }], ['c:C', { note: 'eigen' }]])); assert.equal(e.w['d:1'].note, 'zelf'); assert.equal(e.w['d:1'].lines[0].label, 'voorschot'); assert.equal(e.customers.find((c) => c.customerId === 'C').note, 'eigen');
  // verschillen
  const d = compareExcel(x, { customers: r.customers, tl, cleanNumber, from: '2025-01-01' }); const nos = (k) => d[k].map((l) => l.number);
  assert.deepStrictEqual([nos('newer'), nos('missing'), nos('unknown'), nos('amount')], [['2025/399'], [], ['2025/873', '2025/3999'], ['2025/310']]); assert.equal(d.amount[0].excel, 1000);
  assert.deepStrictEqual(d.openCockpit.map((l) => l.offer).sort(), ['2025/2718', '2025/2719']); assert.deepStrictEqual(d.openExcel, [], 'geschrapte offerte telt niet als open');
  // ondertussen gefactureerd: geen verschil, wel als "niets meer te factureren" is aangeklikt
  const later = [...tl, inv('z', '2026/1', 4224.14, '2026-02-01', { deal_ref: '1' })]; assert.deepStrictEqual(compareExcel(x, { customers: go(new Map(), later).customers, tl: later, cleanNumber }).openExcel, []);
  assert.match(compareExcel(x, { customers: go(new Map([['d:1', { done: true }]])).customers, tl, cleanNumber }).openExcel[0].why, /niets meer/);

  if (!process.env.TEST_DATABASE_URL) { console.log('LEDGER IMPORT TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const { LedgerService } = require('../src/billing/ledgerService'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }); await pool.query('DELETE FROM ledger_excel');
  const s = new LedgerService({ pool, client: {} }); const isa = { name: 'Isabel', email: 'isabel@ecofinity.eu' }; const file = Buffer.from(await wb.xlsx.writeBuffer());
  await assert.rejects(s.importExcel(file, 'a.xlsx', { email: 'matthias@ecofinity.eu' }), (err) => err.status === 403); assert.equal((await s.compare(isa)).excel, null);
  const c = await s.importExcel(file, 'a.xlsx', isa); assert.equal(c.excel.lastNumber, '2025/3999'); assert.ok(c.diff.unknown.length); assert.equal((await s.overview({}, isa)).excel.fileName, 'a.xlsx');
  wb.modified = new Date('2020-01-01'); await assert.rejects(s.importExcel(Buffer.from(await wb.xlsx.writeBuffer()), 'oud.xlsx', isa), (err) => err.status === 409);
  await pool.query('DELETE FROM ledger_excel'); await pool.end(); console.log('LEDGER IMPORT TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
