const assert = require('assert');
const { isReminderDue, render, refFor } = require('../src/repairs/repairService');

const cfg = { reminderEnabled: true, reminderAfterDays: 14, repeatEveryDays: 7, maxReminders: 3 };
const r = { status: 'bij_hersteller', sent_at: '2026-11-01T10:00:00Z', repairer_email: 'h@x.be', reminder_count: 0, last_reminder_at: null };
assert.equal(isReminderDue(r, cfg, '2026-11-14'), false, '13 dagen');
assert.equal(isReminderDue(r, cfg, '2026-11-15'), true, '14 dagen');
assert.equal(isReminderDue({ ...r, status: 'terug' }, cfg, '2026-12-01'), false, 'al terug');
assert.equal(isReminderDue({ ...r, repairer_email: null }, cfg, '2026-12-01'), false, 'geen e-mail hersteller');
assert.equal(isReminderDue(r, { ...cfg, reminderEnabled: false }, '2026-12-01'), false, 'uitgeschakeld');
assert.equal(isReminderDue({ ...r, reminder_count: 1, last_reminder_at: '2026-11-15T10:00:00Z' }, cfg, '2026-11-21'), false, 'nog geen 7 dagen');
assert.equal(isReminderDue({ ...r, reminder_count: 1, last_reminder_at: '2026-11-15T10:00:00Z' }, cfg, '2026-11-22'), true, '7 dagen later');
assert.equal(isReminderDue({ ...r, reminder_count: 3, last_reminder_at: '2026-11-01T10:00:00Z' }, cfg, '2026-12-30'), false, 'max');
assert.equal(refFor(7, '2026-12-05T10:00:00Z'), 'HST-2026-0007');
assert.equal(render('{ref} {merk} {x} {herstellerref}', { ref: 'HST-2026-0001', merk: 'Hilti' }), 'HST-2026-0001 Hilti {x} [herstellerref invullen]');
console.log('REPAIRS TESTS OK');
