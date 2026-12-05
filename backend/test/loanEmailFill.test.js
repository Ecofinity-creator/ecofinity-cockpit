const assert = require('assert');
const { LoanReminderService } = require('../src/mail/loanReminderService');

(async () => {
  const loans = [
    { id: 1, customer_type: 'contact', customer_id: 'c1', customer_email: null, email_checked_at: null, returned_on: null },
    { id: 2, customer_type: 'company', customer_id: 'k1', customer_email: null, email_checked_at: null, returned_on: null },
  ];
  const pool = {
    async query(sql, p) {
      if (/FROM loans WHERE returned_on IS NULL AND customer_email IS NULL/.test(sql)) return { rows: loans.filter((l) => !l.customer_email) };
      if (/UPDATE loans SET customer_email/.test(sql)) { const l = loans.find((x) => x.id === p[0]); l.customer_email = l.customer_email || p[1]; l.email_checked_at = new Date(); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const calls = [];
  const client = { async call(ep, b) { calls.push(ep); return ep === 'contacts.info' ? { data: { emails: [{ type: 'primary', email: 'Chris@Telenet.be' }] } } : { data: { emails: [] } }; } };
  const svc = new LoanReminderService({ pool, client, mailService: { mailer: { configured: true } } });
  const r = await svc.fillMissingEmails(5);
  assert.deepStrictEqual(r, { checked: 2, filled: 1 });
  assert.strictEqual(loans[0].customer_email, 'chris@telenet.be');
  assert.strictEqual(loans[1].customer_email, null);
  assert.deepStrictEqual(calls, ['contacts.info', 'companies.info']);
  // net gecontroleerd zonder resultaat: niet opnieuw opzoeken (tenzij geforceerd)
  const again = await svc._ensureEmail(loans[1]);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(again.customer_email, null);
  console.log('LOAN EMAIL FILL TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
