const assert = require('assert');
const { InterventionService, render, warrantyGuess, cleanWorkOrder, invoiceLines } = require('../src/interventions/interventionService');

// garantie
assert.deepEqual(warrantyGuess('2025-03-10', 2, '2026-12-13'), { until: '2027-03-10', inWarranty: true });
assert.equal(warrantyGuess('2023-03-10', 2, '2026-12-13').inWarranty, false);
assert.equal(warrantyGuess(null, 2), null);

// tekst
assert.equal(render('{aanspreking}, {probleem} {x}', { aanspreking: 'Beste Jan', probleem: 'lek' }), 'Beste Jan, lek {x}');
assert.equal(render('a\n\n{vervolg}\n\nb', { vervolg: '' }), 'a\n\nb');

// werkbon
assert.throws(() => cleanWorkOrder({ text: '  ' }), /Beschrijf/);
const wo = cleanWorkOrder({ text: 'Druk bijgevuld', hours: '1,5', materials: [{ desc: 'Expansievat', qty: 1 }, { desc: '' }], travel: true, signaturePng: 'javascript:x' });
assert.equal(wo.hours, 1.5);
assert.equal(wo.materials.length, 1);
assert.equal(wo.signaturePng, null, 'enkel echte PNG-data');
assert.equal(cleanWorkOrder({ text: 'x', signaturePng: 'data:image/png;base64,iVBORw0KGgo=' }).signaturePng, 'data:image/png;base64,iVBORw0KGgo=');

// factuurlijnen
const lines = invoiceLines({ description: 'Warmtepomp geeft fout E12' }, wo, { hourlyRate: 65, travelCost: 45 }, '14 december 2026');
assert.deepEqual(lines.map((l) => [l.description, l.quantity, l.amount]), [['Verplaatsing', 1, 45], ['Arbeid interventie 14 december 2026', 1.5, 65], ['Expansievat', 1, 0]]);
assert.match(lines[0].extendedDescription, /fout E12[\s\S]*Druk bijgevuld/);
assert.equal(invoiceLines({ description: 'x' }, { text: 'y', hours: 0, travel: false, materials: [] }, {}, 'd')[0].description, 'Interventie d');

// extra velden
assert.deepEqual(InterventionService.extraFields({ billing: 'betalend', customerEmail: 'Jan@X.be', installDate: '2025-01-02', projectId: 'p-1' }),
  { billing: 'betalend', customer_email: 'jan@x.be', install_date: '2025-01-02', project_id: 'p-1' });
assert.throws(() => InterventionService.extraFields({ billing: 'gratis' }), /facturatie/);
assert.throws(() => InterventionService.extraFields({ customerEmail: 'geen-mail' }), /e-mailadres/);

// service: werkbon -> afgewerkt + verslag + conceptfactuur (nep-db en nep-Teamleader)
(async () => {
  const row = { id: 7, kind: 'interventie', customer_type: 'contact', customer_id: 'c1', customer_name: 'Jan Peeters', customer_email: 'jan@klant.be',
    description: 'Warmtepomp geeft fout E12', urgency: 'dringend', status: 'ingepland', billing: 'betalend', created_at: new Date().toISOString(), workorder: null, invoice_id: null, invoice_state: null };
  const sent = []; const drafts = [];
  const pool = { query: async (sql, p = []) => {
    if (/FROM settings/.test(sql)) return { rows: [{ value: { hourlyRate: 65, travelCost: 45 } }] };
    if (/SELECT i\.\*, w\.name AS work_type_name, p\.project_title/.test(sql)) return { rows: [{ ...row }] };
    if (/UPDATE interventions SET workorder/.test(sql)) { row.workorder = JSON.parse(p[1]); row.status = p[2]; return { rows: [] }; }
    if (/SET invoice_state = 'bezig'/.test(sql)) { if (row.invoice_id || row.invoice_state === 'bezig') return { rows: [] }; row.invoice_state = 'bezig'; return { rows: [{ id: 7 }] }; }
    if (/SET invoice_id = \$2/.test(sql)) { row.invoice_id = p[1]; row.invoice_state = 'gemaakt'; return { rows: [] }; }
    if (/SET invoice_state = 'fout'/.test(sql)) { row.invoice_state = 'fout'; return { rows: [] }; }
    if (/report_mail_at|received_mail_at/.test(sql)) return { rows: [] };
    return { rows: [] };
  } };
  const client = { call: async (ep, body) => {
    if (ep === 'contacts.info') return { data: { first_name: 'Jan', last_name: 'Peeters', payment_term: { type: 'after_invoice_date', days: 14 } } };
    if (ep === 'invoices.draft') { drafts.push(body); return { data: { id: 'inv-1' } }; }
    return { data: {} };
  } };
  const mailService = { configured: true, mailer: { from: 'info@ecofinity.eu', send: async (m) => sent.push(m) }, getSettings: async () => ({ bcc: '' }), _compose: async (b) => ({ html: b }) };
  const billing = { _taxRates: async () => [{ id: 'tax21', rate: 0.21, department: { id: 'dep1' } }, { id: 'tax6', rate: 0.06, department: { id: 'dep1' } }] };
  const svc = new InterventionService({ pool, client, mailService, billing, replyMailbox: null });

  const out = await svc.saveWorkOrder(7, { text: 'Druk bijgevuld, fout gewist', hours: 1, materials: [{ desc: 'Expansievat 8 l', qty: 1 }] }, { user: { name: 'Arne' } });
  assert.equal(out.status, 'afgewerkt');
  assert.equal(out.report.sent, true);
  assert.equal(sent[0].to[0], 'jan@klant.be');
  assert.match(sent[0].html, /Beste Jan/);
  assert.match(sent[0].html, /Arne/);
  assert.match(sent[0].html, /Druk bijgevuld/);
  assert.equal(out.invoice.created, true);
  assert.equal(drafts[0].invoicee.customer.id, 'c1');
  assert.equal(drafts[0].department_id, 'dep1');
  assert.equal(drafts[0].grouped_lines[0].line_items[0].tax_rate_id, 'tax21');
  assert.equal(drafts[0].grouped_lines[0].line_items[1].unit_price.amount, 65);
  // tweede keer: geen tweede concept
  const again = await svc.createInvoice(7, 'Steven');
  assert.equal(again.created, false);
  assert.equal(drafts.length, 1);

  // vervolgbezoek nodig: blijft open, geen factuur
  row.status = 'ingepland'; row.invoice_id = null; row.invoice_state = null; drafts.length = 0;
  const fu = await svc.saveWorkOrder(7, { text: 'Onderdeel besteld', followUp: true }, { user: { name: 'Arne' } });
  assert.equal(fu.followUp, true);
  assert.notEqual(fu.status, 'afgewerkt');
  assert.equal(fu.invoice, undefined);
  assert.match(sent[sent.length - 1].html, /nog eens terug/);

  console.log('interventions.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
