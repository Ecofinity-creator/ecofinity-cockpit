const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { isReminderDue, parseAmount, render, refFor } = require('../src/returns/returnService');
const code128 = require('../src/returns/code128');

// rappel: enkel na ophaling, zonder creditnota/vervanging
const cfg = { reminderEnabled: true, reminderAfterDays: 21, repeatEveryDays: 7, maxReminders: 3 };
const r = { status: 'opgehaald', picked_up_at: '2026-11-01T11:00:00Z', supplier_email: 'retour@lev.be', reminder_count: 0, last_reminder_at: null };
assert.equal(isReminderDue(r, cfg, '2026-11-21'), false, '20 dagen');
assert.equal(isReminderDue(r, cfg, '2026-11-22'), true, '21 dagen');
assert.equal(isReminderDue({ ...r, status: 'afgehandeld' }, cfg, '2026-12-30'), false, 'al afgehandeld');
assert.equal(isReminderDue({ ...r, status: 'aangemeld' }, cfg, '2026-12-30'), false, 'nog niet opgehaald');
assert.equal(isReminderDue({ ...r, supplier_email: null }, cfg, '2026-12-30'), false, 'geen e-mail');
assert.equal(isReminderDue({ ...r, reminder_count: 1, last_reminder_at: '2026-11-22T10:00:00Z' }, cfg, '2026-11-28'), false, 'nog geen 7 dagen');
assert.equal(isReminderDue({ ...r, reminder_count: 1, last_reminder_at: '2026-11-22T10:00:00Z' }, cfg, '2026-11-29'), true, '7 dagen later');
assert.equal(isReminderDue({ ...r, reminder_count: 3 }, cfg, '2027-01-30'), false, 'max bereikt');
assert.equal(isReminderDue(r, { ...cfg, reminderEnabled: false }, '2026-12-30'), false, 'uitgeschakeld');

// bedragen in Belgische notatie
assert.equal(parseAmount('1.234,50'), 1234.5);
assert.equal(parseAmount('€ 89,9'), 89.9);
assert.equal(parseAmount('120'), 120);
assert.equal(parseAmount(45.678), 45.68);
assert.equal(parseAmount(''), null);
assert.ok(Number.isNaN(parseAmount('twaalf')));

assert.equal(refFor(12, '2026-12-19T08:00:00Z'), 'RET-2026-0012');
assert.equal(render('{ref} {artikel} {x} {retournr}', { ref: 'RET-2026-0001', artikel: 'Omvormer' }), 'RET-2026-0001 Omvormer {x} [retournr invullen]');

// Code 128: tabel correct (107 unieke patronen van 11 modules) en controlecijfer
assert.equal(code128.PATTERNS.length, 106);
assert.ok(code128.PATTERNS.every((p) => p.split('').reduce((a, b) => a + +b, 0) === 11), 'elk patroon = 11 modules');
assert.equal(new Set(code128.PATTERNS).size, 106, 'patronen uniek');
// "PJJ123C": (104 + 48·1 + 42·2 + 42·3 + 17·4 + 18·5 + 19·6 + 35·7) mod 103 = 879 mod 103 = 55
const vals = code128.encodeValues('PJJ123C');
assert.equal(vals[0], 104); assert.equal(vals[vals.length - 1], 55);
// breedtes terug decoderen geeft dezelfde waarden
const w = code128.widths('RET-2026-0001');
assert.equal(w.length, (13 + 2) * 6 + 7);
const back = []; for (let i = 0; i + 6 <= w.length - 7; i += 6) back.push(code128.PATTERNS.indexOf(w.slice(i, i + 6).join('')));
assert.deepEqual(back, code128.encodeValues('RET-2026-0001'));
assert.ok(code128.toSvg('RET-2026-0001').startsWith('<svg'));
assert.throws(() => code128.encodeValues('é'), /barcode/);

if (!process.env.TEST_PG_URL) { console.log('RETURNS TESTS OK (SQL overgeslagen, geen TEST_PG_URL)'); process.exit(0); }

const { Pool } = require('pg');
const { ReturnService } = require('../src/returns/returnService');
const build = require('../src/api/returnRoutes');

(async () => {
  const pool = new Pool({ connectionString: process.env.TEST_PG_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query('TRUNCATE supplier_return_events, supplier_returns RESTART IDENTITY CASCADE');
  await pool.query(`DELETE FROM settings WHERE key = 'supplier_returns'`);
  const sup = (await pool.query(`INSERT INTO suppliers (name, kind, email, reminder_email) VALUES ('Facq','groothandel','info@facq.test','retour@facq.test') RETURNING id`)).rows[0].id;
  const sent = [];
  const mailService = { configured: true, mailer: { send: async (m) => { sent.push(m); } }, getSettings: async () => ({ copyBcc: '' }), _compose: async (b) => ({ html: b }) };
  let role = 'admin';
  const app = express(); app.use((req, res, next) => { req.user = { name: 'Steven', role }; next(); });
  app.use(require('../src/auth/roles').financeFilter);
  const svc = new ReturnService({ pool, mailService });
  app.use('/v', build({ returns: svc, allowedOrigins: [], qrcode: require('qrcode') }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/v`;
  const call = (p, body) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ s: r.status, b: await r.json() }));
  try {
    assert.equal((await call('/returns', { supplierId: sup })).s, 400, 'artikel verplicht');
    const c = await call('/returns', { supplierId: sup, item: 'Omvormer SMA STP 10.0', articleNo: '123456', quantity: '1', serial: 'SN99', reasonType: 'defect', reason: 'Geeft foutcode 3501', desiredOutcome: 'vervanging', orderRef: 'LB 778812', customer: 'Familie Peeters' });
    assert.equal(c.s, 200, JSON.stringify(c.b));
    const id = c.b.id;
    assert.equal(c.b.ref, `RET-${new Date().getFullYear()}-0001`);
    assert.equal(c.b.status, 'aangemaakt');
    assert.equal(c.b.supplier_email, 'retour@facq.test', 'rappeladres van de leverancier eerst');
    // mail aanmelden -> aangemeld
    const pv = await call(`/returns/${id}/mail?kind=request`);
    assert.ok(pv.b.body.includes('Omvormer SMA STP 10.0') && pv.b.body.includes('LB 778812'));
    assert.equal((await call(`/returns/${id}/request`, { to: pv.b.to, subject: pv.b.subject, body: pv.b.body })).s, 200);
    assert.equal(sent.length, 1);
    let g = await call(`/returns/${id}`);
    assert.equal(g.b.status, 'aangemeld');
    // retournummer + ophaling plannen, barcodes
    g = await call(`/returns/${id}`, { supplierRma: 'RMA-55120', pickupDate: '2026-12-22', carrier: 'DPD' });
    assert.equal(g.b.supplier_rma, 'RMA-55120');
    assert.equal(g.b.pickup_planned_on, '2026-12-22');
    assert.equal((await call(`/returns/${id}`, { pickupDate: '2026-12-22' })).b.events.filter((e) => e.event === 'ophaling gepland').length, 1, 'zelfde datum = geen wijziging');
    const codes = await call(`/returns/${id}/codes`);
    assert.ok(codes.b.ref.startsWith('<svg') && codes.b.rma.startsWith('<svg') && codes.b.qr.includes('<svg'));
    assert.equal((await call('/scan/rma-55120')).b.id, id, 'zoeken op retournummer');
    assert.equal((await call(`/scan/${encodeURIComponent(c.b.ref)}`)).b.id, id, 'zoeken op barcode');
    assert.equal((await call(`/returns/${id}`, { supplierId: sup })).s, 200, 'zelfde leverancier mag');
    // ophaling met retourbon
    g = await call(`/returns/${id}`, { action: 'pickedUp', date: '2026-12-22', returnNoteNo: 'RB-9001' });
    assert.equal(g.s, 200, JSON.stringify(g.b));
    assert.equal(g.b.status, 'opgehaald'); assert.equal(g.b.return_note_no, 'RB-9001');
    assert.equal((await call(`/returns/${id}`, { action: 'pickedUp' })).s, 400, 'niet twee keer ophalen');
    // rappel: 21 dagen later automatisch
    let due = await svc.runDue({ now: new Date('2027-01-11T10:00:00+01:00'), force: true });
    assert.equal(due.sent, 0, 'pas na 21 dagen');
    due = await svc.runDue({ now: new Date('2027-01-12T10:00:00+01:00'), force: true });
    assert.equal(due.sent, 1, JSON.stringify(due));
    assert.ok(sent[1].subject.includes('Rappel retour'));
    // vervangtoestel
    g = await call(`/returns/${id}`, { action: 'replaced', date: '2027-01-15', replacementSerial: 'SN-NEW-1' });
    assert.equal(g.b.status, 'afgehandeld'); assert.equal(g.b.outcome, 'vervanging'); assert.equal(g.b.replacement_delivered_on, '2027-01-15');
    assert.equal((await call('/returns')).b.length, 0, 'afgehandeld uit de lijst');
    assert.equal((await call('/returns?status=all')).b.length, 1);
    assert.equal((await call(`/returns/${id}`, { action: 'cancel' })).s, 400, 'afgesloten');
    g = await call(`/returns/${id}`, { action: 'reopen' });
    assert.equal(g.b.status, 'opgehaald');

    // tweede retour: creditnota met bedrag; gewone gebruiker ziet het bedrag niet
    const c2 = (await call('/returns', { supplierId: sup, item: 'Kabel 3G2,5', quantity: '2,5', reasonType: 'teveel', desiredOutcome: 'creditnota' })).b;
    assert.equal(Number(c2.quantity), 2.5);
    assert.equal((await call(`/returns/${c2.id}`, { action: 'credit', creditNoteNo: '' })).s, 400);
    assert.equal((await call(`/returns/${c2.id}`, { action: 'credit', creditNoteNo: 'CN-1', creditAmount: 'abc' })).s, 400);
    g = await call(`/returns/${c2.id}`, { action: 'credit', creditNoteNo: 'CN-2026-118', creditAmount: '1.234,50', date: '2027-01-05' });
    assert.equal(g.s, 200, JSON.stringify(g.b)); assert.equal(Number(g.b.credit_amount), 1234.5);
    role = 'user';
    g = await call(`/returns/${c2.id}`);
    assert.equal(g.b.credit_amount, undefined, 'bedrag verborgen voor gebruiker');
    assert.equal((await call('/config', { maxReminders: 1 })).s, 403, 'instellingen enkel supervisor');
    role = 'admin';
    assert.equal((await call('/returns', { supplierId: sup, item: 'x', reasonType: 'andere' })).s, 400, 'andere vraagt toelichting');
    const ev = (await call(`/returns/${id}`)).b.events.map((e) => e.event);
    assert.ok(['aangemaakt', 'retouraanvraag verstuurd', 'aangemeld bij leverancier', 'retournummer leverancier', 'ophaling gepland', 'opgehaald', 'rappel verstuurd', 'vervangtoestel geleverd', 'heropend'].every((e) => ev.includes(e)), ev.join(', '));
    console.log('RETURNS TESTS OK (met SQL)');
  } finally { srv.close(); await pool.end(); }
})().catch((err) => { console.error(err); process.exit(1); });
