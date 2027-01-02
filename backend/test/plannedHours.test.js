const a = require('assert');
const { plannedHours } = require('../src/billing/plannedHours');
const L = (description, quantity, price, x = {}) => ({ description, quantity, unit_price: { amount: price, currency: 'EUR' }, ...x });
const Q = (...g) => ({ grouped_lines: g.map(([title, ...line_items]) => ({ section: { title }, line_items })) });
a.deepStrictEqual(plannedHours(Q(['Materiaal', L('Diversen bekabeling', 1, 100), L('Buis', 40, 55)], ['Werk', L('Monteren stookplaats', 32, 55), L('Isoleren leidingen', 6, 55)], ['Opmerkingen', L('OpmerkingAlg: Opmerking', 1, 0), L('Onderhoud: Onderhoud', 1, 0)])), { hours: 38, unclear: [] }, 'offerte van Steven');
a.deepStrictEqual(plannedHours(Q(['WERK ', L('Plaatsing', 1, 1250), L('Keuring elektriciteit', 1, 150), L('Verplaatsing', 2, 45)])), { hours: null, unclear: ['Plaatsing (1 x € 1250)'] }, 'vaste prijs: melden, niet raden');
a.strictEqual(plannedHours(Q(['Laadpunt', L('Laadpaal', 1, 900), L('Werk plaatsen kabel', 4, 55), L('Programmatie', 3, 130, { unit: { name: 'uur' } })])).hours, 7, 'losse werklijn en eenheid uur');
a.strictEqual(plannedHours(Q(['Installatiemateriaal', L('Klem', 10, 50)])).hours, null); a.strictEqual(plannedHours(null).hours, null); a.strictEqual(plannedHours(Q(['Werk', L('x', 0, 55)])).hours, null);
// samengesteld artikel: de uren zitten in de prijs; een samenstelling zonder uren is enkel materiaal, ook in de sectie Werk
{ const sets = new Map([['S1', { hours: 0.75, items: [] }], ['S2', { hours: 0, items: [] }]]); const P = (id) => ({ product: { type: 'product', id } });
  a.deepStrictEqual(plannedHours(Q(['Elektriciteit', L('Dubbel stopcontact', 4, 78.55, P('S1'))], ['Werk', L('Bord', 2, 55), L('Lichtpunt', 3, 60, P('S2'))]), sets), { hours: 5, unclear: [] }); a.strictEqual(plannedHours(Q(['X', L('Lichtpunt', 3, 60, P('S2'))]), sets).hours, null); }
(async () => {
  const Bi = require('../src/billing/billingService'); const sets = []; const s = Object.create((Bi.BillingService || Bi).prototype);
  s.pool = { query: async (q, p) => { if (/^\s*SELECT/.test(q)) return { rows: [{ deal_id: 'A' }, { deal_id: 'B' }, { deal_id: 'C' }] }; sets.push(p); return { rows: [] }; } };
  s._dealWithAcceptedQuotation = async (id) => { if (id === 'B') throw new Error('weg'); if (id === 'C') throw Object.assign(new Error('druk'), { status: 429 }); return { quotation: Q(['Werk', L('x', 8, 55)]) }; };
  a.deepStrictEqual(await s.fillPlannedHours(), { done: 1, more: false }); a.deepStrictEqual(sets, [['A', 8, null], ['B', null, null]], 'fout: niet eindeloos opnieuw; druk: stoppen');
  console.log('plannedHours.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
