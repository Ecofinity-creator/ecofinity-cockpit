const assert = require('assert');
const { LoanReminderService, isDue, inOfficeHours, render } = require('../src/mail/loanReminderService');

const cfg = { enabled: true, firstAfterDays: 1, repeatEveryDays: 7, maxReminders: 3 };
const base = { id: 1, item: 'Bouwdroger', loaned_on: '2026-11-20', customer_type: 'contact', customer_id: 'c1', returned_on: null, reminders_enabled: true, expected_back: '2026-12-01', customer_email: 'jan@x.be', reminder_count: 0, last_reminder_at: null };

// isDue
assert.equal(isDue(base, cfg, '2026-12-01'), false, 'op de dag zelf nog niet');
assert.equal(isDue(base, cfg, '2026-12-02'), true, '1 dag te laat');
assert.equal(isDue({ ...base, returned_on: '2026-12-02' }, cfg, '2026-12-05'), false, 'teruggebracht');
assert.equal(isDue({ ...base, customer_email: null }, cfg, '2026-12-05'), false, 'geen e-mail');
assert.equal(isDue({ ...base, reminders_enabled: false }, cfg, '2026-12-05'), false, 'uitgezet per uitlening');
assert.equal(isDue({ ...base, expected_back: null }, cfg, '2026-12-05'), false, 'geen datum');
assert.equal(isDue(base, { ...cfg, enabled: false }, '2026-12-05'), false, 'globaal uit');
assert.equal(isDue({ ...base, reminder_count: 1, last_reminder_at: '2026-12-02T09:00:00Z' }, cfg, '2026-12-08'), false, 'nog geen 7 dagen');
assert.equal(isDue({ ...base, reminder_count: 1, last_reminder_at: '2026-12-02T09:00:00Z' }, cfg, '2026-12-09'), true, 'na 7 dagen opnieuw');
assert.equal(isDue({ ...base, reminder_count: 3, last_reminder_at: '2026-11-01T09:00:00Z' }, cfg, '2026-12-20'), false, 'max bereikt');

// kantooruren (Brussel)
assert.equal(inOfficeHours(new Date('2026-12-07T09:30:00Z')), true, 'maandag 10u30');
assert.equal(inOfficeHours(new Date('2026-12-07T06:00:00Z')), false, 'maandag 7u');
assert.equal(inOfficeHours(new Date('2026-12-05T10:00:00Z')), false, 'zaterdag');

assert.equal(render('{aanspreking}, {item} {onbekend} {dagentelaat}', { aanspreking: 'Beste Jan', item: 'Ladder' }), 'Beste Jan, Ladder {onbekend} [dagentelaat invullen]');

(async () => {
  const loans = [{ ...base }, { ...base, id: 2, customer_email: null }, { ...base, id: 3, expected_back: '2026-12-20' }];
  const q = [];
  const pool = { query: async (sql, p) => {
    q.push([sql, p]);
    if (/FROM settings/.test(sql)) return { rows: [] };
    if (/SELECT \* FROM loans WHERE returned_on IS NULL/.test(sql)) return { rows: loans.filter((l) => l.customer_email) };
    if (/SELECT \* FROM loans WHERE id/.test(sql)) return { rows: loans.filter((l) => l.id === p[0]) };
    if (/UPDATE loans SET last_reminder_at = now\(\) WHERE id/.test(sql)) return { rows: [{ id: p[0] }] };
    return { rows: [] };
  } };
  const sent = [];
  const mailService = { configured: true, mailer: { send: async (m) => { sent.push(m); } }, getSettings: async () => ({ bcc: 'tl@x.be', copyBcc: '' }), _compose: async (b) => ({ html: b, attachments: [] }) };
  const client = { call: async () => ({ data: { first_name: 'Jan', last_name: 'Peeters' } }) };
  const svc = new LoanReminderService({ pool, client, mailService });
  const r = await svc.runDue({ now: new Date('2026-12-07T09:30:00Z') });
  assert.equal(r.sent, 1, 'enkel de te late met e-mail');
  assert.deepEqual(sent[0].to, ['jan@x.be']); assert.deepEqual(sent[0].bcc, ['tl@x.be']);
  assert.match(sent[0].html, /^Beste Jan,/); assert.match(sent[0].html, /1 december 2026/); assert.match(sent[0].subject, /Bouwdroger/);
  assert.ok(q.some(([s]) => /INSERT INTO loan_reminders/.test(s)), 'gelogd');
  assert.ok(q.some(([s]) => /reminder_count = reminder_count \+ 1/.test(s)), 'teller verhoogd');
  const r2 = await svc.runDue({ now: new Date('2026-12-05T10:00:00Z') });
  assert.equal(r2.skipped, true, 'niet in het weekend');
  await assert.rejects(svc.sendNow(1, { to: 'jan@x.be', subject: 'x', body: '[item invullen]' }), /Vul eerst in/);
  // bevestigingsmail bij een nieuwe uitlening
  q.length = 0; sent.length = 0;
  const c = await svc.sendConfirmation({ ...base, id: 9, expected_back: null }, { author: 'Isabel' });
  assert.equal(c.sent, true);
  assert.match(sent[0].subject, /^Bevestiging uitlening – Bouwdroger/);
  assert.match(sent[0].html, /Uitgeleend op: 20 november 2026/); assert.match(sent[0].html, /Terug te bezorgen: nog af te spreken/);
  assert.ok(q.some(([s2, p2]) => /INSERT INTO loan_reminders/.test(s2) && p2[8] === 'confirm'), 'gelogd als bevestiging');
  assert.ok(!q.some(([s2]) => /reminder_count = reminder_count \+ 1/.test(s2)), 'telt niet als herinnering');
  assert.equal((await svc.sendConfirmation({ ...base, customer_email: null })).sent, false, 'geen e-mail: niets');
  console.log('LOAN REMINDER TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
