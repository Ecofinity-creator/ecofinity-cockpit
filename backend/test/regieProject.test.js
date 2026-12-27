const assert = require('assert');
const { attachRegieDeals, newRegieDealId, isRegieDeal } = require('../src/regie/regieDeal');
const { RegieProjectService } = require('../src/regie/regieProjectService');

(async () => {
  const id = newRegieDealId(); assert.ok(isRegieDeal(id) && /^[A-Za-z0-9-]{1,64}$/.test(`ck-${id}`));
  const calls = [];
  const pool = { query: async (sql) => ({ rows: /NOT LIKE/.test(sql) ? [{ deal_id: 'D1' }] : [{ deal_id: id, customer: 'Jan', title: 'Regie', closed: '2026-11-27', customer_tl_id: 'C1', customer_tl_type: 'contact' }] }) };
  const c = attachRegieDeals({ call: async (a, b) => { calls.push([a, b]); return { data: a === 'deals.info' ? { department: { id: 'DEP' } } : { id: 'x' } }; } }, pool);

  const deal = (await c.call('deals.info', { id })).data;
  assert.deepStrictEqual([deal.lead.customer, deal.status, deal.department, deal.quotations], [{ type: 'contact', id: 'C1' }, 'won', { id: 'DEP' }, []]);
  calls.length = 0;
  await c.call('deals.move', { id, phase_id: 'p' });
  assert.deepStrictEqual((await c.call('invoices.list', { filter: { deal_id: id } })).data, [], 'nooit zonder filter naar Teamleader');
  assert.deepStrictEqual((await c.call('projects-v2/projects.list', { filter: { deal_ids: [id] } })).data, []);
  assert.strictEqual(calls.length, 0);
  await c.call('deals.list', { filter: { ids: [id, 'D2'] } });
  await c.call('events.create', { title: 'x', links: [{ type: 'deal', id }, { type: 'contact', id: 'C1' }] });
  await c.call('notes.create', { subject: { type: 'deal', id }, content: 'y' });
  await c.call('deals.info', { id: 'D9' });
  assert.deepStrictEqual(calls, [['deals.list', { filter: { ids: ['D2'] } }], ['events.create', { title: 'x', links: [{ type: 'contact', id: 'C1' }] }], ['notes.create', { subject: { type: 'contact', id: 'C1' }, content: 'y' }], ['deals.info', { id: 'D9' }]]);

  const s = new RegieProjectService({ pool: { connect: () => { throw new Error('geen db nodig'); } } }); const ok = { customerId: 'C1', entryIds: ['e1'], title: 'Regie', vat: 0.06, stage: 'klaar' };
  for (const bad of [{ entryIds: [] }, { title: ' ' }, { vat: 0.12 }, { stage: 'constructor' }, { customerId: "x'" }]) await assert.rejects(s.create({ ...ok, ...bad }), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  console.log('regieProject.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
