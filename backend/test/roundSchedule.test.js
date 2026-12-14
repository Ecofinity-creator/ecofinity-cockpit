const assert = require('assert');
const { isWorkTime, roundDue, settings } = require('../src/jobs/roundSchedule');

const s = settings({});
// maandag 14/12/2026 09:00 Brussel = 08:00 UTC
assert.equal(isWorkTime(new Date('2026-12-14T08:00:00Z'), s), true);
assert.equal(isWorkTime(new Date('2026-12-14T05:59:00Z'), s), false, '06:59 nog niet');
assert.equal(isWorkTime(new Date('2026-12-14T18:00:00Z'), s), false, '19:00 voorbij');
assert.equal(isWorkTime(new Date('2026-12-19T10:00:00Z'), s), true, 'zaterdag');
assert.equal(isWorkTime(new Date('2026-12-20T10:00:00Z'), s), false, 'zondag');
assert.equal(isWorkTime(new Date('2026-07-06T05:30:00Z'), s), true, 'zomertijd: 07:30 Brussel');

const work = Date.parse('2026-12-14T09:00:00Z');
assert.equal(roundDue(0, work, s), true);
assert.equal(roundDue(work - 3 * 60000, work, s), false);
assert.equal(roundDue(work - 4.6 * 60000, work, s), true);
const night = Date.parse('2026-12-14T23:00:00Z');
assert.equal(roundDue(night - 10 * 60000, night, s), false);
assert.equal(roundDue(night - 30 * 60000, night, s), true);

const c = settings({ ROUND_MINUTES_QUIET: '60', WORK_HOURS: '6-20', WORK_DAYS: '1-5' });
assert.deepEqual(c, { workMinutes: 5, quietMinutes: 60, hours: [6, 20], days: [1, 5] });
assert.equal(isWorkTime(new Date('2026-12-19T10:00:00Z'), c), false, 'zaterdag niet bij 1-5');
console.log('ROUND SCHEDULE TESTS OK');
