// Interventie "via regieproject": telt niet mee op de ticketfactuur en blokkeert ze niet.
const assert = require('node:assert');

if (!process.env.TEST_DATABASE_URL) { console.log('TICKET BILLING TESTS overgeslagen (geen TEST_DATABASE_URL)'); process.exit(0); }
const { Pool } = require('pg');
const { TicketBilling } = require('../src/tickets/ticketBilling');
const { InterventionService } = require('../src/interventions/interventionService');

(async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const cu = 'tb-klant'; const deal = 'regie-00000000-0000-0000-0000-0000000000tb'; const pid = `ck-${deal}`; let t; let iv;
  const clean = async () => {
    await pool.query('DELETE FROM interventions WHERE customer_id = $1', [cu]); await pool.query('DELETE FROM deals WHERE deal_id = $1', [deal]);
    await pool.query("DELETE FROM tickets WHERE number = 'T-TB-1'");
  };
  try {
    await clean();
    t = (await pool.query("INSERT INTO tickets (number, subject, customer_id, customer_type) VALUES ('T-TB-1','Lek',$1,'contact') RETURNING id", [cu])).rows[0].id;
    await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at, customer_id) VALUES ($1,'K','Regie',CURRENT_DATE,$2)", [deal, cu]);
    await pool.query("INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, local_only, ticket_id) VALUES ($1,$2,'Regie','06',TRUE,$3)", [pid, deal, t]);
    iv = (await pool.query("INSERT INTO interventions (kind, customer_id, customer_type, customer_name, description, status, ticket_id) VALUES ('interventie',$1,'contact','K','Lek','ingepland',$2) RETURNING id", [cu, t])).rows[0].id;
    const line = { description: 'Werkuren', quantity: 1.5, amount: 65, taxRateId: 'x' };
    const billing = { _taxRates: async () => [{ id: 'x', rate: 0.06 }, { id: 'y', rate: 0.21 }], preview: async () => ({ lines: [line], blocked: null, warnings: [] }) };
    const tb = new TicketBilling({ pool, billing, interventions: { getSettings: async () => ({ vatRate: 0.06 }), _looseOrderLines: async () => ({ ids: [], lines: [], numbers: [] }) } });
    let p = await tb.preview(t);
    assert.ok(p.blocked, 'nog te kiezen: geblokkeerd'); assert.strictEqual(String(p.parts.find((x) => x.kind === 'interventie').id), String(iv));


    assert.strictEqual(InterventionService.extraFields({ billing: 'regie' }).billing, 'regie'); assert.throws(() => InterventionService.extraFields({ billing: 'iets' }));
    await pool.query("UPDATE interventions SET billing = 'regie' WHERE id = $1", [iv]);
    p = await tb.preview(t); assert.strictEqual(p.blocked, null); assert.strictEqual(p.parts.length, 1); assert.strictEqual(p.total, 97.5);
    await pool.query("UPDATE interventions SET billing = 'betalend' WHERE id = $1", [iv]);
    p = await tb.preview(t); assert.ok(/geen werkbon in de cockpit/.test(p.blocked));
    console.log('TICKET BILLING TESTS OK');
  } finally { await clean(); await pool.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
