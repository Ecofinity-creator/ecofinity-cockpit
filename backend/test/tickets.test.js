const assert = require('assert');
const { numberFromSubject, numberFromText, isInternalForward, cleanSubject, customerWaitAction, partyWaitAction, inOfficeHours, render } = require('../src/tickets/ticketService');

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

console.log('tickets: ok');
