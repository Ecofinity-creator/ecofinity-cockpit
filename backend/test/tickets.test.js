const assert = require('assert');
const { numberFromSubject, numberFromText, isInternalForward, originalSender, forwardText, quickMailsFor, DEFAULTS, TicketService, cleanSubject, customerWaitAction, partyWaitAction, inOfficeHours, render } = require('../src/tickets/ticketService');

// ticketnummer in het onderwerp
assert.equal(numberFromSubject('RE: [T-2026-0042] Warmtepomp lekt'), 'T-2026-0042');
assert.equal(numberFromSubject('Antw: t-2026-0007 vraag'), 'T-2026-0007');
assert.equal(numberFromSubject('Offerte 2026/417'), null);
assert.equal(numberFromText('Beste,\ndeze display is defect (ons ticket t-2026-0042). Kan dit hersteld worden?'), 'T-2026-0042');
assert.equal(numberFromText('Geen nummer hier'), null);
assert.equal(isInternalForward('steven@ecofinity.eu', 'Doorst: [T-2026-0042] Uw bericht', 'ecofinity.eu'), true);
assert.equal(isInternalForward('steven@ecofinity.eu', 'FW: iets', 'ecofinity.eu'), true);
assert.equal(isInternalForward('steven@ecofinity.eu', 'RE: iets', 'ecofinity.eu'), false, 'antwoord van een collega is geen doorsturen');
assert.equal(isInternalForward('klant@gmail.com', 'FW: iets', 'ecofinity.eu'), false);
assert.equal(cleanSubject('RE: Antw: [T-2026-0042] Warmtepomp lekt'), 'Warmtepomp lekt');
assert.equal(cleanSubject('  '), '(geen onderwerp)');

// teksten
assert.equal(render('{aanspreking} {nummer} {x}', { aanspreking: 'Beste Jan', nummer: 'T-1' }), 'Beste Jan T-1 {x}');

// wachten op de klant: rappel na 3 d, sluiten na 7 d
const s = { customerReminderDays: 3, customerCloseDays: 7, partyReminderDays: 3, partyMaxReminders: 3 };
const day = 864e5; const now = Date.parse('2026-12-14T10:00:00Z');
const w = (d, extra = {}) => ({ status: 'wacht_klant', waiting_since: new Date(now - d * day).toISOString(), customer_reminded_at: null, ...extra });
assert.equal(customerWaitAction(w(1), s, now), null);
assert.equal(customerWaitAction(w(3.1), s, now), 'remind');
assert.equal(customerWaitAction(w(4, { customer_reminded_at: new Date(now - day).toISOString() }), s, now), null, 'maar één rappel');
assert.equal(customerWaitAction(w(7.2, { customer_reminded_at: new Date(now - 4 * day).toISOString() }), s, now), 'close');
assert.equal(customerWaitAction({ ...w(9), status: 'open' }, s, now), null);

// leveranciers: om de 3 d, max. 3 rappels, daarna signaleren
const p = (d, extra = {}) => ({ waiting: true, gave_up_at: null, waiting_since: new Date(now - d * day).toISOString(), last_reminder_at: null, reminder_count: 0, ...extra });
assert.equal(partyWaitAction(p(2), s, now), null);
assert.equal(partyWaitAction(p(3.5), s, now), 'remind');
assert.equal(partyWaitAction(p(10, { reminder_count: 1, last_reminder_at: new Date(now - day).toISOString() }), s, now), null);
assert.equal(partyWaitAction(p(12, { reminder_count: 3, last_reminder_at: new Date(now - 3.2 * day).toISOString() }), s, now), 'giveup');
assert.equal(partyWaitAction(p(12, { waiting: false }), s, now), null);

// kantooruren (Brussel)
assert.equal(inOfficeHours(new Date('2026-12-14T09:00:00Z')), true);   // ma 10u
assert.equal(inOfficeHours(new Date('2026-12-13T09:00:00Z')), false);  // zondag
assert.equal(inOfficeHours(new Date('2026-12-14T19:00:00Z')), false);  // 20u

// doorgestuurde mail: oorspronkelijke afzender
const kop = (van, extra = '') => `Van: ${van}\nVerzonden: woensdag 23 december 2026 10:00\nAan: Info <info@ecofinity.eu>\nOnderwerp: Vraag\n\n${extra}`;
const own = 'ecofinity.eu';
const fwd = `Kan iemand dit bekijken?\n\nMet vriendelijke groeten\nSteven\n\n________________________________\n${kop('Jan Klant <Jan@Gmail.com>', 'De omvormer valt uit.')}`;
assert.deepEqual(originalSender(fwd, own), { email: 'jan@gmail.com', name: 'Jan Klant' });
assert.ok(forwardText(fwd).includes('De omvormer valt uit.'), 'tekst van de klant blijft bewaard');
assert.deepEqual(originalSender('---------- Forwarded message ---------\nFrom: An <an@x.be>\nDate: Wed\nSubject: y\nTo: z\n', own), { email: 'an@x.be', name: 'An' });
assert.deepEqual(originalSender(kop('Jan <jan@x.be<mailto:jan@x.be>>'), own), { email: 'jan@x.be', name: 'Jan' });
assert.deepEqual(originalSender(kop('jan@x.be'), own), { email: 'jan@x.be', name: null });
assert.deepEqual(originalSender(kop('Isabel <isabel@ecofinity.eu>', kop('Jan <jan@x.be>')), own), { email: 'jan@x.be', name: 'Jan' }, 'intern doorgestuurd: collega overslaan');
assert.equal(originalSender(kop('Steven <steven@ecofinity.eu>'), own), null);
assert.equal(originalSender(kop('Jan Klant', kop('Piet <piet@x.be>')), own), null, 'kop zonder adres: niet gokken');
assert.equal(originalSender('Van: de week was er een probleem, mail jan@x.be\nGroeten', own), null, 'gewone tekst is geen kop');

// volledige verwerking met nagebootste database en mailbox
async function verwerk({ from = 'steven@ecofinity.eu', subject = 'FW: Vraag', body, suppliers = [] }) {
  const logs = []; let ticket = null; const acks = []; const zoek = [];
  const pool = { query: async (sql, v = []) => {
    if (/INSERT INTO tickets /.test(sql)) { ticket = { id: 1, number: v[0], subject: v[1], customer_name: v[4], customer_email: v[5] }; return { rows: [ticket] }; }
    if (/INSERT INTO ticket_messages/.test(sql)) { logs.push({ kind: v[1], body: v[8] }); return { rows: [{ id: logs.length }] }; }
    if (/INSERT INTO ticket_counters/.test(sql)) return { rows: [{ n: 7 }] };
    if (/FROM suppliers/.test(sql)) return { rows: suppliers };
    if (/lower\(customer_email\) = \$1/.test(sql)) zoek.push(v[0]);
    return { rows: [] };
  } };
  const svc = new TicketService({ pool, client: null, mailService: null, mailConfig: {}, defaultMailbox: 'tickets@ecofinity.eu' });
  svc._mailbox = async () => ({ watcher: { _graph: async () => ({ body: { content: body }, uniqueBody: { content: body } }) } });
  svc._ack = async (t) => { if (t.customer_email) acks.push(t.customer_email); };
  const r = await svc._process({ id: 'm1', subject, from: { emailAddress: { address: from, name: 'Afzender' } }, bodyPreview: '', receivedDateTime: '2026-12-23T10:42:00Z' }, { mailbox: 'tickets@ecofinity.eu' });
  return { r, ticket, logs, acks, zoek };
}
(async () => {
  let x = await verwerk({ body: fwd });
  assert.equal(x.r, 'nieuw'); assert.equal(x.ticket.customer_email, 'jan@gmail.com'); assert.equal(x.ticket.customer_name, 'Jan Klant');
  assert.deepEqual(x.acks, ['jan@gmail.com']); assert.deepEqual(x.zoek, ['jan@gmail.com']);
  assert.ok(x.logs[0].body.includes('De omvormer valt uit.'));
  x = await verwerk({ body: 'Zie bijlage' });
  assert.equal(x.ticket.customer_email, null); assert.equal(x.ticket.customer_name, 'Klant nog koppelen'); assert.deepEqual(x.acks, []); assert.deepEqual(x.zoek, []);
  x = await verwerk({ body: kop('Facq <orders@facq.be>'), suppliers: [{ email: 'orders@facq.be' }] });
  assert.equal(x.ticket.customer_email, null, 'leverancier krijgt geen ontvangstmail');
  x = await verwerk({ body: kop('X <noreply@shop.be>') });
  assert.deepEqual(x.acks, []);
  x = await verwerk({ from: 'klant@gmail.com', subject: 'Vraag', body: 'Hallo' });
  assert.equal(x.ticket.customer_email, 'klant@gmail.com'); assert.deepEqual(x.acks, ['klant@gmail.com']); assert.equal(x.logs.length, 1);
  // onderwerp en klant wijzigen
  const upd = [];
  const svc = new TicketService({ pool: { query: async (sql, v) => { upd.push([sql, v]); return { rows: /SELECT \* FROM tickets/.test(sql) ? [{ id: 1, subject: 'Oud', customer_email: 'steven@ecofinity.eu', customer_phone: '055' }] : [] }; } }, client: null, mailService: null, mailConfig: {}, defaultMailbox: 'tickets@ecofinity.eu' });
  await svc.setSubject(1, '  Nieuw   onderwerp ', 'Steven');
  assert.deepEqual(upd.find(([q]) => /SET subject/.test(q))[1], [1, 'Nieuw onderwerp']);
  await assert.rejects(() => svc.setSubject(1, ' '), /onderwerp/);
  await svc.setCustomer(1, { id: 'c1', type: 'contact', name: 'Sofie', email: 'sofie@x.be', phone: null });
  assert.deepEqual(upd.find(([q]) => /SET customer_type/.test(q))[1].slice(4), ['sofie@x.be', null], 'telefoon van de vorige klant blijft niet staan');
  // standaardmails
  const qm = quickMailsFor({ number: 'T-2026-0007', subject: 'Omvormer' }, DEFAULTS.templates, 'Beste Jan');
  assert.deepEqual(qm.map((q) => q.key), ['ontvangst', 'inBehandeling', 'nietBereikt', 'opgelost']);
  assert.ok(qm.every((q) => !/\{[a-z]+\}/i.test(q.subject + q.body) && q.body.startsWith('Beste Jan,')));
  assert.deepEqual(qm.filter((q) => q.close).map((q) => q.key), ['opgelost']);
  const uit = []; const st = [];
  svc._ticket = async () => ({ id: 1, number: 'T-2026-0007', subject: 'Omvormer', status: 'open', customer_email: 'jan@x.be' });
  svc._send = async (t, m) => { uit.push(m); return { sent: true }; };
  svc.setStatus = async (id, b) => { st.push(b.status); };
  await svc.reply(1, { to: 'klant', text: 'Hallo', template: 'opgelost', close: true }, 'Steven');
  await svc.reply(1, { to: 'klant', text: 'Hallo', template: 'rappelPartij' }, 'Steven');
  assert.deepEqual(uit.map((m) => m.subject), ['[T-2026-0007] Opgelost: Omvormer', 'Omvormer']);
  assert.deepEqual(st, ['gesloten']);
  console.log('tickets: ok');
})().catch((e) => { console.error(e); process.exit(1); });
