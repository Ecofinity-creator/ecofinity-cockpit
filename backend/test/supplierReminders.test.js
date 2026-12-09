const assert = require('assert');
const { SupplierReminderService, isDue, isDueReorder, orderLine, reorderLine } = require('../src/mail/supplierReminderService');

const cfg = { enabled: true, firstAfterDays: 1, repeatEveryDays: 3, maxReminders: 2, subject: 'Update leverdatum{klantnummer}', body: '{contact},\n{bestellingen}' };
const base = { closed: false, delivery_date: '2026-12-01', delivery_supplier_id: 1, current_phase_code: '03', cockpit_phase_code: null, delivery_reminder_count: 0, delivery_last_reminder_at: null };
assert.strictEqual(isDue(base, cfg, '2026-12-01'), false, 'op de leverdatum zelf nog niet');
assert.strictEqual(isDue(base, cfg, '2026-12-02'), true);
assert.strictEqual(isDue({ ...base, current_phase_code: '04' }, cfg, '2026-12-05'), false, 'al geleverd -> geen rappel');
assert.strictEqual(isDue({ ...base, cockpit_phase_code: '03b' }, cfg, '2026-12-05'), false, 'geleverd, wachten op OK');
assert.strictEqual(isDue({ ...base, delivery_supplier_id: null }, cfg, '2026-12-05'), false);
assert.strictEqual(isDue({ ...base, delivery_reminder_count: 1, delivery_last_reminder_at: '2026-12-02T10:00:00Z' }, cfg, '2026-12-04'), false, 'herhaling pas na 3 dagen');
assert.strictEqual(isDue({ ...base, delivery_reminder_count: 1, delivery_last_reminder_at: '2026-12-02T10:00:00Z' }, cfg, '2026-12-05'), true);
assert.strictEqual(isDue({ ...base, delivery_reminder_count: 2 }, cfg, '2026-12-20'), false, 'maximum bereikt');
assert.strictEqual(isDue(base, { ...cfg, enabled: false }, '2026-12-05'), false);
assert.ok(orderLine({ ...base, delivery_order_ref: 'SO-123', customer: 'Fam. Peeters', project_title: 'Warmtepomp' }).includes('Bestelling SO-123 (Fam. Peeters – Warmtepomp)'));

const rb = { status: 'besteld', expected: '2026-12-01', eff_supplier_id: 1, reminder_count: 0, last_reminder_at: null };
assert.strictEqual(isDueReorder(rb, cfg, '2026-12-01'), false);
assert.strictEqual(isDueReorder(rb, cfg, '2026-12-02'), true);
assert.strictEqual(isDueReorder({ ...rb, status: 'ontvangen' }, cfg, '2026-12-05'), false);
assert.strictEqual(isDueReorder({ ...rb, reminder_count: 2 }, cfg, '2026-12-20'), false);
assert.ok(reorderLine({ ...rb, order_ref: 'VO27/04664', description: 'Beugels 150mm', quantity: '50' }).startsWith('- Bestelling VO27/04664 (Beugels 150mm – 50): voorziene levering'));

(async () => {
  // automatische ronde: één mail per leverancier, enkel met rappeladres
  const projects = [
    { ...base, project_id: 'a', customer: 'A', project_title: 'PV', delivery_order_ref: 'R1' },
    { ...base, project_id: 'b', customer: 'B', project_title: 'WP' },
    { ...base, project_id: 'c', customer: 'C', delivery_supplier_id: 2 },
  ];
  const suppliers = { 1: { id: 1, name: 'Lev 1', reminder_email: 'orders@lev1.be', contact_name: 'Jan Peeters', customer_number: '777' }, 2: { id: 2, name: 'Lev 2', reminder_email: null } };
  const sent = []; const logs = []; const counted = [];
  const pool = { async query(sql, p = []) {
    if (/FROM projects p JOIN deals/.test(sql)) return { rows: projects };
    if (/FROM reorder_requests r LEFT JOIN material_items/.test(sql)) return { rows: [{ ...rb, id: 9, description: 'Beugels', order_ref: 'VO27' }] };
    if (/UPDATE reorder_requests SET last_reminder_at = now\(\) WHERE id = ANY/.test(sql)) return { rows: p[0].map((id) => ({ id })) };
    if (/reminder_count = reminder_count \+ 1/.test(sql)) { counted.push(...p[0].map((x) => 'r' + x)); return { rows: [] }; }
    if (/FROM suppliers WHERE id/.test(sql)) return { rows: [suppliers[p[0]]] };
    if (/SET delivery_last_reminder_at = now\(\) WHERE project_id = ANY/.test(sql)) return { rows: p[0].map((project_id) => ({ project_id })) };
    if (/INSERT INTO supplier_reminders/.test(sql)) { logs.push(p); return { rows: [] }; }
    if (/delivery_reminder_count \+ 1/.test(sql)) { counted.push(...p[0]); return { rows: [] }; }
    if (/FROM settings/.test(sql)) return { rows: [{ value: cfg }] };
    throw new Error('onverwachte query: ' + sql.slice(0, 50));
  } };
  const mailService = { configured: true, mailer: { send: async (m) => sent.push(m) }, getSettings: async () => ({ bcc: '' }), _compose: async (b) => ({ html: b }) };
  const svc = new SupplierReminderService({ pool, mailService });
  const r = await svc.runDue({ now: new Date('2026-12-07T10:00:00Z'), force: true });
  assert.strictEqual(r.sent, 1, 'enkel Lev 1 (Lev 2 heeft geen rappeladres)');
  assert.deepStrictEqual(sent[0].to, ['orders@lev1.be']);
  assert.strictEqual(sent[0].subject, 'Update leverdatum (klantnr. 777)');
  assert.ok(sent[0].html.startsWith('Beste Jan,') && sent[0].html.includes('Bestelling R1 (A – PV)') && sent[0].html.includes('(B – WP)'));
  assert.ok(sent[0].html.includes('Bestelling VO27 (Beugels)'));
  assert.deepStrictEqual(counted.sort(), ['a', 'b', 'r9']);
  assert.strictEqual(logs[0][5], 'sent');
  console.log('SUPPLIER REMINDERS OK');
})().catch((e) => { console.error(e); process.exit(1); });
