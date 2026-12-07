const assert = require('assert');
const LiveDataProvider = require('../src/data/liveDataProvider');

// Rooktest: listProjects bouwt een volledige kaart (fase, afspraak, financieel) zonder terugval.
(async () => {
  const pool = { async query(sql) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM deals ORDER BY/.test(q)) return { rows: [{ deal_id: 'd1', has_linked_project: true, customer: 'Fam. Test', title: 'WP', priority_rank: 1, estimated_value: 1000, deal_closed_at: '2026-11-01' }] };
    if (/^SELECT \* FROM projects$/.test(q)) return { rows: [{ project_id: 'p1', deal_id: 'd1', current_phase_code: '05', closed: false, synced_at: new Date() }] };
    if (/FROM project_appointments/.test(q)) return { rows: [{ project_id: 'p1', install_date: '2026-12-08', start_time: '07:30', confirmed_at: '2026-12-07T08:00:00Z', confirmed_by: 'Steven' }] };
    return { rows: [] };
  } };
  const p = new LiveDataProvider(pool, { getAttentionThresholdDays: async () => 7 });
  const [v] = await p.listProjects();
  assert.strictEqual(v.projectId, 'p1');
  assert.strictEqual(v.currentPhaseCode || (v.currentPhase && v.currentPhase.code) || v.phaseCode, '05', JSON.stringify(v).slice(0, 300));
  assert.ok(v.appointment && v.appointment.confirmedAt, 'afspraak bevestigd');
  assert.ok(v.financials && v.financials.totalExcl === 1000);
  console.log('LIVE DATA OK');
})().catch((e) => { console.error(e); process.exit(1); });
