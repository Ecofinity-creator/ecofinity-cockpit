const assert = require('assert');
const { InspectionService, validRrn, validEan } = require('../src/inspections/inspectionService');

// --- rijksregisternummer ---
const rrn = (base) => { const c = String(97 - (Number(base) % 97)).padStart(2, '0'); return base + c; };
const rrn2000 = (base) => { const c = String(97 - (Number(`2${base}`) % 97)).padStart(2, '0'); return base + c; };
assert.strictEqual(validRrn(rrn('850730033')), '85.07.30-033.' + rrn('850730033').slice(9));
assert.ok(validRrn(rrn2000('050101123')), 'geboren na 1999');
assert.ok(validRrn('85.07.30-033.' + rrn('850730033').slice(9)), 'met punten en streepje');
assert.strictEqual(validRrn('1234'), null);

// --- EAN ---
const ean = (p17) => { let s = 0; for (let i = 0; i < 17; i += 1) s += Number(p17[i]) * (i % 2 === 0 ? 3 : 1); return p17 + ((10 - (s % 10)) % 10); };
const goodEan = ean('54144880000000123');
assert.strictEqual(validEan(goodEan), goodEan);
assert.strictEqual(validEan(goodEan.slice(0, 17) + ((Number(goodEan[17]) + 1) % 10)), null, 'fout controlecijfer');
assert.strictEqual(validEan(ean('44144880000000123')), null, 'moet met 54 beginnen');

// --- submit + Teamleader (fake pool/client) ---
(async () => {
  const req = { project_id: 'p1', token: 'x'.repeat(32), proposed_day: '2099-01-10', chosen_day: null, status: 'sent', rrn_ok: false, ean_ok: false,
    rrn_pending: null, ean_pending: null, created_at: new Date(), project_title: 'PV', deal_id: 'd1', customer: 'Fam. Test', customer_tl_id: 'c1', customer_tl_type: 'contact' };
  const days = [{ day: '2099-01-10', capacity: 2, note: null, booked: 1 }, { day: '2099-01-17', capacity: 2, note: null, booked: 0 }];
  const advanced = [];
  const pool = { async query(sql, p = []) {
    if (/UPDATE projects p SET cockpit_phase_code = '06b'/.test(sql)) { assert.ok(/p.cockpit_phase_code = '06a'/.test(sql) && /q.status = 'confirmed'/.test(sql)); advanced.push(p[0]); return { rows: [{ project_id: p[0] }] }; }
    if (/INSERT INTO phase_writes/.test(sql)) { assert.strictEqual(p[2], '06b'); return { rows: [] }; }
    if (/FROM inspection_days/.test(sql)) return { rows: days };
    if (/FROM settings/.test(sql)) return { rows: [] };
    if (/INSERT INTO settings/.test(sql)) return { rows: [] };
    if (/WHERE q.token/.test(sql) || /WHERE q.project_id/.test(sql)) return { rows: [{ ...req }] };
    if (/SET status = \$2, chosen_day = \$3, customer_note/.test(sql)) { Object.assign(req, { status: p[1], chosen_day: p[2], customer_note: p[3], rrn_pending: p[4], ean_pending: p[5] }); return { rows: [] }; }
    if (/SET rrn_ok = rrn_ok OR/.test(sql)) { Object.assign(req, { rrn_ok: true, ean_ok: true, rrn_pending: null, ean_pending: null, tl_error: null }); return { rows: [] }; }
    if (/SET tl_error/.test(sql)) { req.tl_error = p[1]; return { rows: [] }; }
    throw new Error('onverwachte query: ' + sql.slice(0, 60));
  } };
  const calls = [];
  const client = {
    async listAll() { return [{ id: 'f-rrn', context: 'contact', label: 'Rijksregister nummer' }, { id: 'f-ean', context: 'contact', label: 'EAN' }, { id: 'f-x', context: 'contact', label: 'Beanstalk' }]; },
    async call(ep, body) { calls.push([ep, body]); return {}; },
  };
  const notes = []; const svc = new InspectionService({ pool, client, notes: { addDealNote: async (d, t) => notes.push(t) }, publicBaseUrl: 'https://x/' });
  assert.strictEqual(svc.link('abc'), 'https://x/keuring/abc');

  // fout RRN -> 400
  await assert.rejects(() => svc.submit(req.token, { choice: 'ok', rrn: '123', ean: goodEan }), (e) => e.status === 400);
  // andere dag die niet vrij is -> 409
  await assert.rejects(() => svc.submit(req.token, { choice: 'other', otherDay: '2099-02-01', rrn: rrn('850730033'), ean: goodEan }), (e) => e.status === 409);

  const r = await svc.submit(req.token, { choice: 'other', otherDay: '2099-01-17', rrn: rrn('850730033'), ean: goodEan, note: 'graag voormiddag' });
  assert.strictEqual(r.status, 'confirmed');
  assert.strictEqual(r.day, '2099-01-17');
  assert.deepStrictEqual(advanced, ['p1'], 'bevestigd -> automatisch naar Keuring ingepland');
  assert.deepStrictEqual(calls[0], ['contacts.update', { id: 'c1', custom_fields: [{ id: 'f-rrn', value: validRrn(rrn('850730033')) }, { id: 'f-ean', value: goodEan }], custom_fields_update_strategy: 'partial' }]);
  assert.ok(req.rrn_ok && req.ean_ok && !req.rrn_pending, 'RRN niet meer in de cockpit bewaard');
  assert.ok(notes[0] && !notes[0].includes('85.07'), 'notitie zonder rijksregisternummer');

  // formulier toont geen RRN, maar wel dat het al ontvangen is
  const f = await svc.formData(req.token);
  assert.ok(f.rrnOk && f.eanOk && !JSON.stringify(f).includes('85.07'));
  assert.strictEqual(f.otherDays.length, 1);

  // Teamleader faalt -> pending blijft + tl_error
  Object.assign(req, { rrn_ok: false, ean_ok: false });
  client.call = async () => { throw new Error('scope ontbreekt'); };
  await svc.submit(req.token, { choice: 'none', rrn: rrn('850730033'), ean: goodEan });
  assert.strictEqual(req.status, 'review');
  assert.strictEqual(advanced.length, 1, 'niet bevestigd -> blijft in Keuring in te plannen');
  assert.ok(req.rrn_pending && req.tl_error === 'scope ontbreekt');
  console.log('INSPECTIONS OK');
})().catch((e) => { console.error(e); process.exit(1); });
