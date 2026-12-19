const assert = require('assert');
const LiveDataProvider = require('../src/data/liveDataProvider');

(async () => {
  const day = 86400000; const now = Date.now();
  const pool = { query: async (sql) => {
    if (/FROM project_phase_history\s+WHERE done/.test(sql)) return { rows: [{ phase_code: '03', d: 10 }, { phase_code: '03', d: 20 }, { phase_code: '03', d: 30 }, { phase_code: '04', d: 5 }] };
    if (/FROM phase_writes/.test(sql)) return { rows: [{ phase_code: '06a', d: 4 }] };
    if (/FROM projects p/.test(sql)) return { rows: [
      { current_phase_code: '03', entered_at: new Date(now - 40 * day) },
      { current_phase_code: '04', entered_at: new Date(now - 8 * day) },
      { current_phase_code: '04', entered_at: null },
      { current_phase_code: '06', cockpit_phase_code: '06b', cockpit_phase_since: new Date(now - 2 * day), entered_at: new Date(now - 30 * day) },
      { current_phase_code: '05', cockpit_phase_code: '06a', entered_at: new Date(now - 3 * day) }, // ongeldige overlay -> telt als 05
    ] };
    return { rows: [] };
  } };
  const lp = new LiveDataProvider(pool, {});
  const st = await lp.getDurationStats();
  const by = Object.fromEntries(st.map((x) => [x.code, x]));
  assert.deepEqual(st.map((x) => x.code), ['01', '02', '03', '03b', '04', '05', '05b', '06', '06a', '06b', '07']);
  assert.equal(by['03'].avg, 20); assert.equal(by['03'].basis, 'afgewerkt'); assert.equal(by['03'].active, 1); assert.equal(by['03'].oldest, 40);
  assert.equal(by['04'].basis, 'lopend', 'minder dan 3 afgewerkt -> lopend'); assert.equal(by['04'].active, 2); assert.equal(by['04'].avg, 8);
  assert.equal(by['06b'].active, 1); assert.equal(by['06b'].oldest, 2); assert.equal(by['06'].active, 0, 'overlay telt niet bij 06');
  assert.equal(by['05'].active, 1);
  assert.equal(by['06a'].completedCount, 1); assert.equal(by['06a'].label, 'Keuring in te plannen');
  assert.equal(by['01'].avg, null); assert.equal(by['01'].oldest, null);
  console.log('DURATION TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
