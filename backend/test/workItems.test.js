const assert = require('assert');
const express = require('express');
const build = require('../src/api/workItemsRoutes');

(async () => {
  const q = [];
  const pool = { query: async (sql, p) => { q.push([sql, p]); return { rows: [{ id: 1, sql }] }; } };
  const client = { listAll: async () => [{ id: 'u1', first_name: 'Isabel', last_name: 'V', status: 'active' }, { id: 'u2', first_name: 'Steven', last_name: 'DG', status: 'active' }, { id: 'u3', first_name: 'Oud', status: 'deactivated' }],
    call: async (ep, b) => {
    if (ep === 'contacts.list') return { data: [{ id: 'c1', first_name: 'Emily', last_name: 'Motte', telephones: [{ type: 'mobile', number: '0470 11' }], emails: [{ email: 'e@x.be' }], primary_address: { line_1: 'Markt 1', postal_code: '9660', city: 'Brakel' } }] };
    if (ep === 'companies.list') throw new Error('scope');
    return { data: [] };
  } };
  const app = express(); app.use('/api/werk', build({ client, pool, allowedOrigins: ['https://cockpit.test'] }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/werk`;
  const req = (path, body, origin = 'https://cockpit.test') => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Origin: origin }, body: body ? JSON.stringify(body) : undefined })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    let r = await req('/customers?q=motte');
    assert.equal(r.status, 200); assert.deepEqual(r.body[0], { type: 'contact', id: 'c1', name: 'Emily Motte', phone: '0470 11', email: 'e@x.be', address: 'Markt 1, 9660 Brakel' });
    r = await req('/customers?q=m'); assert.deepEqual(r.body, [], 'min. 2 tekens');
    r = await req('/interventions', null, 'https://evil.test'); assert.equal(r.status, 403);
    r = await req('/interventions', { customer: { type: 'contact', id: 'c1', name: 'Emily Motte' }, description: 'Lekkend ventiel buitenunit', urgency: 'dringend', author: 'Isabel' });
    assert.equal(r.status, 200); assert.match(q.at(-1)[0], /INSERT INTO interventions/); assert.equal(q.at(-1)[1][6], 'dringend'); assert.equal(q.at(-1)[1][8], 'open');
    r = await req('/interventions', { customer: { name: 'Vrije klant' }, description: '' }); assert.equal(r.status, 400, 'omschrijving verplicht');
    r = await req('/interventions', { customer: {}, description: 'x' }); assert.equal(r.status, 400, 'klant verplicht');
    r = await req('/interventions/1', { status: 'ingepland', plannedDate: '2026-12-03', author: 'Steven' });
    assert.equal(r.status, 200); assert.match(q.at(-1)[0], /UPDATE interventions i SET planned_date = \$2, status = \$3/);
    r = await req('/interventions/1', { status: 'weg' }); assert.equal(r.status, 400);
    r = await req('/loans', { customer: { name: 'Jan Peeters' }, item: 'Bouwdroger', expectedBack: '2026-12-15' });
    assert.equal(r.status, 200); assert.equal(q.at(-1)[1][7], '2026-12-15');
    r = await req('/loans', { customer: { name: 'Jan' }, item: 'x', expectedBack: '15/12' }); assert.equal(r.status, 400, 'datumformaat');
    r = await req('/users'); assert.deepEqual(r.body.map((u) => u.name), ['Isabel V', 'Steven DG'], 'enkel actieve medewerkers');
    r = await req('/loans', { customer: { name: 'Jan' }, item: 'Ladder', loanedById: 'u1' });
    assert.equal(r.status, 200); assert.deepEqual(q.at(-1)[1].slice(10, 12), ['u1', 'Isabel V']);
    r = await req('/loans', { customer: { name: 'Jan' }, item: 'Ladder', loanedById: 'bestaat-niet' }); assert.equal(r.status, 400);
    r = await req('/loans/1', { returnedOn: '2026-12-10', receivedById: 'u2' });
    assert.match(q.at(-1)[0], /received_by_id = \$3, received_by_name = \$4/); assert.deepEqual(q.at(-1)[1].slice(1, 4), ['2026-12-10', 'u2', 'Steven DG']);
    r = await req('/loans/1', { returnedOn: '2026-12-10' }); assert.equal(r.status, 200); assert.match(q.at(-1)[0], /returned_on = \$2/);
    r = await req('/loans', { customer: { name: 'Jan', email: 'Jan@X.be' }, item: 'Ladder', remindersEnabled: false });
    assert.equal(r.status, 200); assert.deepEqual(q.at(-1)[1].slice(-3), ['jan@x.be', false, null], 'e-mail + herinnering uit');
    r = await req('/loans', { customer: { name: 'Jan' }, item: 'Perstang', takenFrom: ' 1-ABC-123 ' });
    assert.equal(r.status, 200); assert.equal(q.at(-1)[1].at(-1), '1-ABC-123', 'genomen uit bewaard');
    r = await req('/loans/1', { takenFrom: 'Magazijn' }); assert.equal(r.status, 200); assert.match(q.at(-1)[0], /taken_from = \$2/);
    r = await req('/loans', { customer: { name: 'Jan', email: 'geen-mail' }, item: 'Ladder' }); assert.equal(r.status, 400);
    r = await req('/loans/1', { expectedBack: '2026-12-20' });
    assert.match(q.at(-1)[0], /reminder_count = CASE WHEN expected_back IS DISTINCT FROM \$3::date/, 'nieuwe datum = herinneringen opnieuw');
    assert.equal(r.body.confirmation, undefined, 'zonder mailservice geen bevestiging');
    r = await req('/loans/1/reminder'); assert.equal(r.status, 502, 'zonder mailservice'); assert.match(r.body.error, /niet beschikbaar/);
    r = await req('/loans'); assert.match(q.at(-1)[0], /returned_on IS NULL/, 'standaard enkel openstaande');
    console.log('WORK ITEMS TESTS OK');
  } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
