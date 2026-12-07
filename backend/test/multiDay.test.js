const assert = require('assert');
const { validateSlot, multiDayNote, appointmentView } = require('../src/planning/appointmentService');

assert.strictEqual(validateSlot({ date: '2026-12-08', start: '07:30', end: '16:00' }).endDate, null);
assert.strictEqual(validateSlot({ date: '2026-12-08', endDate: '2026-12-08' }).endDate, null, 'zelfde dag = één dag');
assert.strictEqual(validateSlot({ date: '2026-12-08', endDate: '2026-12-10' }).endDate, '2026-12-10');
assert.throws(() => validateSlot({ date: '2026-12-08', endDate: '2026-12-07' }), /na de eerste dag/);
assert.throws(() => validateSlot({ date: '2026-12-01', endDate: '2027-01-15' }), /3 weken/);
assert.strictEqual(multiDayNote({ date: '2026-12-08', endDate: '2026-12-10', start: '07:30', end: '16:00' }), '\nMeerdaagse uitvoering: 08/12/2026 t/m 10/12/2026, telkens van 07:30 tot 16:00.');
assert.strictEqual(multiDayNote({ date: '2026-12-08' }), '');
assert.strictEqual(appointmentView({ install_date: '2026-12-08', end_date: '2026-12-10' }).endDate, '2026-12-10');

// klantmail: datum en uur bij meerdere dagen
const CustomerMailService = require('../src/mail/customerMailService');
(async () => {
  const pool = { async query(sql) {
    if (/FROM settings/.test(sql)) return { rows: [] };
    return { rows: [] };
  } };
  const svc = new CustomerMailService({ pool, projectsRepo: { getProjectRow: async () => ({ project_id: 'p', deal_id: 'd', project_title: 'Warmtepomp' }) }, mailer: null });
  svc._recipient = async () => ({ deal: {}, emails: ['x@y.be'], aanspreking: 'Beste', klant: 'X' });
  const { vars } = await svc._vars('p', '05v', { installDate: '2026-12-08', installEndDate: '2026-12-10', start: '07:30', end: '16:00' });
  assert.strictEqual(vars.uitvoeringsdatum, '8 december 2026 tot en met 10 december 2026');
  assert.strictEqual(vars.uur, ', telkens van 7:30 tot 16:00');
  const one = (await svc._vars('p', '05v', { installDate: '2026-12-08', start: '07:30', end: '16:00' })).vars;
  assert.strictEqual(one.uitvoeringsdatum, '8 december 2026');
  assert.strictEqual(one.uur, ' van 7:30 tot 16:00');
  console.log('MULTIDAY OK');
})().catch((e) => { console.error(e); process.exit(1); });
