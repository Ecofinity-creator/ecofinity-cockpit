const assert = require('assert');
const Svc = require('../src/quotes/quoteFollowupService');
const calls = [];
const api = {
  listOpenDeals: async () => (calls.push('list'), { deals: [
    { id: 'd1', title: 'WP', created_at: '2026-11-01T10:00:00+00:00', estimated_closing_date: '2026-11-20', current_phase: { id: 'p1' }, responsible_user: { id: 'u1' }, lead: { customer: { type: 'contact', id: 'c1' } }, estimated_value: { amount: 1000, currency: 'EUR' }, web_url: 'https://focus.teamleader.eu/x' },
    { id: 'd2', title: 'PV', created_at: '2026-11-25T10:00:00+00:00', lead: { customer: { type: 'company', id: 'c2' } } },
  ], included: [{ id: 'c1', first_name: 'Jan', last_name: 'Maes' }, { id: 'c2', name: 'Bakkerij X' }] }),
  listDealPhases: async () => [{ id: 'p1', name: 'Offerte verstuurd' }],
  listUsers: async () => { throw new Error('scope ontbreekt'); },
  listLostReasons: async () => [{ id: 'r1', name: 'Elders besteld' }],
  getDealWithCustomer: async () => ({ deal: { status: 'open', quotations: [{ type: 'quotation', id: 'q1' }], lead: { customer: { type: 'contact', id: 'c1' } } },
    included: { contact: [{ id: 'c1', first_name: 'Jan', telephones: [{ type: 'fax', number: '09 1' }, { type: 'mobile', number: '0470 11 22 33' }], emails: [{ type: 'primary', email: 'jan@x.be' }],
      addresses: [{ type: 'invoicing', address: { line_1: 'Kerkstraat 1', postal_code: '9660', city: 'Brakel' } }, { type: 'primary', address: { line_1: 'Markt 5', postal_code: '9600', city: 'Ronse' } }] }] } }),
  getQuotation: async () => ({ id: 'q1', name: 'Offerte 1', status: 'expired', created_at: '2026-11-01' }),
  listDealNotes: async () => [{ id: 'n1', content: 'oud', added_at: '2026-11-02T09:00:00+00:00', author: { id: 'u1' } }],
  addDealNote: async (id, c) => calls.push(['note', id, c]),
  loseDeal: async (id, b) => calls.push(['lose', id, b]),
  setEstimatedClosingDate: async (id, d) => calls.push(['upd', id, d]),
};
const rows = [];
const pool = { query: async (sql, p) => { if (/INSERT/.test(sql)) rows.push(p); return { rows: /DISTINCT/.test(sql) ? rows.map(r=>({deal_id:r[0],action:r[1],content:r[2],author:r[3],created_at:new Date()})) : [] }; } };
(async () => {
  const s = new Svc({ quotesApi: api, pool });
  const now = new Date('2026-11-28T12:00:00');
  let r = await s.listOpenQuotes({ now });
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].customer, 'Jan Maes'); assert.equal(r.items[1].customer, 'Bakkerij X');
  assert.equal(r.items[0].followUp.code, 'late'); assert.equal(r.items[1].followUp.code, 'none');
  assert.equal(r.items[0].phaseName, 'Offerte verstuurd'); assert.equal(r.items[0].responsible, null);
  await s.listOpenQuotes({ now }); assert.equal(calls.filter(c=>c==='list').length, 1, 'cache');
  await s.addFeedback('d1', { content: '  gebeld  ', author: 'Steven' });
  assert.deepEqual(calls.at(-1), ['note', 'd1', 'Opvolging offerte (Steven) via cockpit:\ngebeld']);
  await assert.rejects(s.addFeedback('d1', { content: '   ' }), /leeg/);
  await assert.rejects(s.markLost('d1', { reasonId: 'r1' }), /Bevestiging/);
  await assert.rejects(s.markLost('d1', { reasonId: 'zz', confirm: true }), /Onbekende/);
  await s.markLost('d1', { reasonId: 'r1', extraInfo: 'bij concurrent', author: 'Steven', confirm: true });
  assert.deepEqual(calls.at(-1), ['lose', 'd1', { reasonId: 'r1', extraInfo: 'bij concurrent (via cockpit, Steven)' }]);
  r = await s.listOpenQuotes({ now }); assert.equal(r.items.length, 1, 'verloren deal uit lijst');
  await s.setFollowUpDate('d2', { date: '2026-12-01' }); assert.deepEqual(calls.at(-1), ['upd', 'd2', '2026-12-01']);
  r = await s.listOpenQuotes({ now }); assert.equal(r.items[0].followUp.code, 'soon');
  assert.equal(r.items[0].lastFeedback.content, 'Volgende opvolging: 2026-12-01');
  const det = await s.getQuoteDetail('d1');
  assert.deepEqual(det.contact.phones, [{ label: 'GSM', number: '0470 11 22 33' }]);
  assert.deepEqual(det.contact.emails, ['jan@x.be']);
  assert.deepEqual(det.contact.addresses.map((a) => a.text), ['Markt 5, 9600 Ronse', 'Kerkstraat 1, 9660 Brakel']);
  assert.equal(det.quotations[0].status, 'expired'); assert.equal(det.notes[0].content, 'oud');
  await s.listOpenQuotes({ now, refresh: true }); assert.equal(calls.filter(c=>c==='list').length, 2, 'refresh');
  console.log('ALLE TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// Stale-while-revalidate + intussen gewonnen deal valt uit de lijst
(async () => {
  let slow = false; let n = 0;
  const api2 = {
    listOpenDeals: async () => { n++; if (slow) await new Promise((r) => setTimeout(r, 200)); return { deals: [{ id: 'a', created_at: '2026-11-01' }, { id: 'b', created_at: '2026-11-01' }], included: [] }; },
    listDealPhases: async () => [], listUsers: async () => [], listLostReasons: async () => [],
    getDealWithCustomer: async (id) => ({ deal: { status: id === 'a' ? 'won' : 'open', quotations: [], lead: { customer: { type: 'company', id: 'x' } } }, included: [{ id: 'x', name: 'X' }] }),
    getCustomer: async () => { throw new Error('scope ontbreekt'); },
    listDealNotes: async () => [],
  };
  const pool2 = { query: async () => ({ rows: [] }) };
  const s2 = new Svc({ quotesApi: api2, pool: pool2 });
  let r = await s2.listOpenQuotes({}); assert.equal(r.items.length, 2); assert.equal(r.refreshing, false);
  const da = await s2.getQuoteDetail('a');
  assert.equal(da.contact, null); assert.match(da.contactError, /scope ontbreekt/, 'fallback-fout netjes gemeld');
  r = await s2.listOpenQuotes({}); assert.equal(r.items.length, 1, 'gewonnen deal verdwijnt na detail-check');
  r = await s2.listOpenQuotes({ refresh: true }); assert.equal(r.items.length, 2); assert.equal(n, 2, 'refresh haalt opnieuw op');
  console.log('STALE/WON TESTS OK');
  // bedrijf zonder telefoon/e-mail: contactpersoon van de deal erbij
  {
    const sv = new Svc({ quotesApi: { getCustomer: async (type, id) => (type === 'company'
      ? { name: 'BV Hedonis', telephones: [], emails: [], addresses: [{ type: 'primary', address: { line_1: 'Lepelstraat 20', postal_code: '9660', city: 'Brakel' } }] }
      : { first_name: 'Pieter', last_name: 'Claes', telephones: [{ type: 'mobile', number: '0475 12 34 56' }], emails: [{ type: 'primary', email: 'pieter@hedonis.be' }] }) }, pool });
    const deal = { lead: { customer: { type: 'company', id: 'co1' }, contact_person: { type: 'contact', id: 'cp1' } } };
    const { contact } = await sv._contactFor(deal, { company: [{ id: 'co1', name: 'BV Hedonis', addresses: [{ type: 'primary', address: { line_1: 'Lepelstraat 20', postal_code: '9660', city: 'Brakel' } }] }] });
    assert.equal(contact.person, 'Pieter Claes'); assert.equal(contact.phones[0].number, '0475 12 34 56'); assert.deepEqual(contact.emails, ['pieter@hedonis.be']);
    assert.equal(contact.addresses.length, 1, 'adres niet dubbel');
    console.log('CONTACTPERSOON OK');
  }
})().catch((e) => { console.error(e); process.exit(1); });
