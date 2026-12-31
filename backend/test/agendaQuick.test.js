const assert = require('assert');
const { AgendaService } = require('../src/planning/agendaService');

(async () => {
  let lists = 0; let release; let title = 'Nieuw';
  const gate = () => new Promise((r) => { release = r; });
  let wait = null;
  const source = {
    users: async () => [{ id: 'u1', name: 'Arne', email: 'a@x.be' }], activityTypes: async () => [], dayOffTypes: async () => [], daysOff: async () => [],
    customerNames: async () => new Map(), notDoneIds: async () => new Set(), hasWorkOrder: async () => false,
    list: async () => { lists += 1; if (wait) await wait; return [{ id: 'ev-1', title, starts_at: '2027-01-04T08:00:00+01:00', ends_at: '2027-01-04T10:00:00+01:00', attendees: [{ type: 'user', id: 'u1' }], links: [] }]; },
  };
  const pool = { query: async () => ({ rows: [] }) };
  const a = new AgendaService({ source, pool });
  a.source = source;
  const row = { id: 'ev-1', title: 'Kopie', description: '', date: '2027-01-04', endDate: '2027-01-04', start: '08:00', end: '10:00', userIds: ['u1'], customer: { type: 'contact', id: 'c1', name: 'Peeters' }, dealId: null, source: 'teamleader' };
  a.copy = { fullAt: async () => 1, between: async () => [{ ...row, customer: { ...row.customer } }], save: async () => 0 };
  const range = ['2026-12-20', '2027-01-20']; const opt = { quick: true, maxAge: 300000 };

  wait = gate(); // Teamleader antwoordt niet: toch meteen antwoord uit de kopie
  const w = await a.week(...range, opt);
  assert.equal(w.events[0].title, 'Kopie'); assert.equal(w.events[0].customer.name, 'Peeters');
  await a.week(...range, opt); await new Promise((r) => setTimeout(r, 10));
  assert.equal(lists, 1, 'één keer vernieuwen, ook bij meerdere vragen');
  wait = null; release(); await new Promise((r) => setTimeout(r, 20));
  assert.equal((await a.week(...range, opt)).events[0].title, 'Nieuw', 'nadien de verse gegevens');
  assert.equal(lists, 1);
  a._cache.get(range.join('|')).at -= 6 * 60 * 1000; title = 'Nog nieuwer';
  assert.equal((await a.week(...range, opt)).events[0].title, 'Nieuw', 'verouderd: meteen tonen');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await a.week(...range, opt)).events[0].title, 'Nog nieuwer');
  // nog geen kopie: gewoon laden
  a.invalidate(); a.copy.fullAt = async () => null;
  assert.equal((await a.week(...range, opt)).events[0].title, 'Nog nieuwer');
  console.log('AGENDA QUICK OK');
})().catch((e) => { console.error(e); process.exit(1); });
