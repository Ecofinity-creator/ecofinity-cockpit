const assert = require('assert');
const { enforceAttendees } = require('../src/planning/agendaService');
(async () => {
  const calls = [];
  const mk = (att) => ({ async call(ep, b) { calls.push([ep, b]); return ep === 'events.info' ? { data: { attendees: att } } : null; } });
  // Teamleader voegde de koppelende gebruiker (s1) toe -> rechtzetten
  assert.strictEqual(await enforceAttendees(mk([{ type: 'user', id: 'u1' }, { type: 'user', id: 's1' }]), 'e1', ['u1']), true);
  assert.deepStrictEqual(calls.at(-1), ['events.update', { id: 'e1', attendees: [{ type: 'user', id: 'u1' }] }]);
  // al correct -> geen update
  calls.length = 0;
  assert.strictEqual(await enforceAttendees(mk([{ type: 'user', id: 'u1' }]), 'e1', ['u1']), false);
  assert.deepStrictEqual(calls.map((c) => c[0]), ['events.info']);
  // fout -> geen crash
  assert.strictEqual(await enforceAttendees({ async call() { throw new Error('x'); } }, 'e1', ['u1']), false);
  console.log('enforceAttendees OK');
})().catch((e) => { console.error(e); process.exit(1); });
