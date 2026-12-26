/** Zoeken in tickets: de zoekterm komt op elke plaats in de query terecht. */
const assert = require('assert'); const { TicketService } = require('../src/tickets/ticketService');
(async () => {
  const s = Object.create(TicketService.prototype); let q; s.pool = { query: async (sql, v) => { q = [sql, v]; return { rows: [] }; } };
  await s.list({ filter: 'mijn', q: ' fluvius ', userId: 7 });
  assert.ok(!q[0].includes('$$')); assert.deepStrictEqual(q[1], [7, '%fluvius%']); assert.strictEqual(q[0].split('ILIKE $2').length, 5); assert.ok(q[0].includes('assignee_id = $1'));
  console.log('TICKET SEARCH OK');
})().catch((e) => { console.error(e); process.exit(1); });
