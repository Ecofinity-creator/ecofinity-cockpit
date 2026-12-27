const a = require('assert');
const { YukiClient, parseTransactions } = require('../src/yuki/yukiClient');
const { aggregate, combine, keyOf, dueMonths, monthEnd } = require('../src/yuki/supplierTurnover');
const T = (id, date, amount, contact, code) => `<GLAccountTransaction ID="${id}"><Date>${date}</Date><Description>Factuur ${id}</Description><Amount>${amount}</Amount><Contact>${contact}</Contact><Project Code="x" /><GLAccountCode>${code}</GLAccountCode></GLAccountTransaction>`;
const body = [T(1, '2026-03-04', '1000.50', 'Cebeo &amp; Co', '600000'), T(2, '2026-03-09', '-100.50', 'CEBEO &amp; CO ', '600000'), T(3, '2026-03-31', '250', 'Verzekeraar', '612000'), T(4, '2026-03-31', '-9000', '', '609000'), T(5, '2026-03-31', '40', '', '604000'), T(6, '2026-03-31', '-1210', 'Cebeo &amp; Co', '440000'), T(7, '2026-04-01', '5', 'Cebeo &amp; Co', '600000')].join('');
const xml = `<soap:Envelope><soap:Body><GLAccountTransactionsResponse><GLAccountTransactionsResult><GLAccountTransactions xmlns="">${body}</GLAccountTransactions></GLAccountTransactionsResult></GLAccountTransactionsResponse></soap:Body></soap:Envelope>`;
const p = parseTransactions(xml); a.strictEqual(p.length, 7); a.deepStrictEqual(p[0], { id: '1', date: '2026-03-04', description: 'Factuur 1', amount: 1000.5, contact: 'Cebeo & Co', code: '600000' });
a.strictEqual(parseTransactions(xml.replace(/</g, '&lt;').replace(/>/g, '&gt;')).length, 7, 'ge-escaped antwoord');
a.deepStrictEqual(aggregate(p, '2026-03'), [{ contact: 'Cebeo & Co', grp: '60', amount: 900, n: 2 }, { contact: 'Verzekeraar', grp: '61', amount: 250, n: 1 }, { contact: '', grp: '60', amount: 40, n: 1 }], 'creditnota eraf, 609/440/andere maand niet');
a.strictEqual(monthEnd('2024-02'), '2024-02-29'); a.strictEqual(monthEnd('2026-12'), '2026-12-31');
const now = Date.parse('2026-12-27T10:00:00Z'); const all = dueMonths(new Map(), '2026-12-27', now); a.strictEqual(all.length, 60); a.strictEqual(all[0], '2026-12'); a.strictEqual(all.at(-1), '2022-01');
const ago = (h) => new Date(now - h * 36e5); a.deepStrictEqual(dueMonths(new Map(all.map((m) => [m, ago(30)])), '2026-12-27', now), ['2026-12', '2026-11', '2026-10']); a.strictEqual(dueMonths(new Map(all.map((m) => [m, ago(200)])), '2026-12-27', now).length, 24);
a.strictEqual(dueMonths(new Map(), '2027-01-02', now).length, 49, 'januari: lopend jaar + 4 volledige jaren');
a.strictEqual(keyOf('G.A.F. nv'), keyOf('GAF')); a.strictEqual(keyOf('Rexel Belgium N.V.'), keyOf('REXEL BELGIUM')); a.notStrictEqual(keyOf('Rexel'), keyOf('Facq')); a.strictEqual(keyOf('BV'), 'bv'); a.strictEqual(keyOf('OEG GmbH Hessisch O'), keyOf('OEG gmbh')); a.strictEqual(keyOf('Q CELLS Benelux'), keyOf('Hanwha Q CELLS GmbH')); a.strictEqual(keyOf(''), '');
const row = (entity, m, contact, amount, grp = '60') => ({ entity, m, contact, grp, amount });
a.deepStrictEqual(combine([row('group', '2024-05', 'CEBEO NV', '100.10'), row('group', '2025-01', 'Cebeo', 5), row('main', '2025-08', 'Cebeo', 7), row('main', '2025-08', 'Isja', 9, '61'), row('main', '2025-08', '', 3)], ['Ecofinity', 'ISJA BV']), [
  { name: 'Cebeo', months: { group: { 60: { '2024-05': 100.1, '2025-01': 5 } }, main: { 60: { '2025-08': 7 } } } }, { name: 'Isja', months: { main: { 61: { '2025-08': 9 } } }, interco: true }, { name: '', months: { main: { 60: { '2025-08': 3 } } } }]);
(async () => {
  let n = 0; const seen = []; const http = { post: async (u, env) => { seen.push(env); if (/<Authenticate /.test(env)) return { status: 200, data: `<AuthenticateResult>s${n += 1}</AuthenticateResult>` }; if (/s1</.test(env)) return { status: 500, data: '<Fault><faultstring>Invalid SessionID</faultstring></Fault>' }; return { status: 200, data: xml }; } };
  const c = new YukiClient({ accessKey: 'k', administrationId: 'A', http }); a.strictEqual((await c.transactions('2026-03-01', '2026-03-31')).length, 7, 'verlopen sessie: opnieuw aanmelden'); a.ok(/<StartDate>2026-03-01<\/StartDate><EndDate>2026-03-31</.test(seen.at(-1)));
  await a.rejects(() => new YukiClient({ accessKey: 'k', administrationId: 'A', http: { post: async (u, e) => ({ status: 200, data: /Authenticate /.test(e) ? '<AuthenticateResult>x</AuthenticateResult>' : '<html/>' }) } }).transactions('a', 'b'), /onverwacht/);
  console.log('supplierTurnover.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
