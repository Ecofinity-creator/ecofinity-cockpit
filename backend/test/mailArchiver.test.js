const assert = require('assert');
const { buildPlan, archiveFor, projectFolderName, MailArchiver } = require('../src/mail/mailArchiver');

assert.strictEqual(archiveFor('Anke Verleysen'), 'Projectarchief A-M');
assert.strictEqual(archiveFor('Mertens'), 'Projectarchief A-M');
assert.strictEqual(archiveFor('Nico Peeters'), 'Projectarchief N-Z');
assert.strictEqual(archiveFor('Émile Z'), 'Projectarchief A-M');
assert.strictEqual(archiveFor('2Grow BV'), 'Projectarchief A-M');
assert.strictEqual(projectFolderName('Warmtepomp lucht/water', '2026'), 'Warmtepomp lucht-water 2026');

const items = buildPlan({
  folders: [
    { id: 'f1', displayName: 'Anke Verleysen' }, // alles af -> nieuw in A-M
    { id: 'f2', displayName: 'Tom Claes' }, // nog lopend
    { id: 'f3', displayName: 'Bartec' }, // geen klant
    { id: 'f4', displayName: 'Nico Peeters' }, // staat al in N-Z -> submap
    { id: 'f5', displayName: 'Jan Mertens' }, // al in archief + 2 afgewerkte -> twijfel
  ],
  projects: [
    { customer: 'Verleysen Anke', project_title: 'Warmtepomp', closed: true, deal_closed_at: '2025-03-01' },
    { customer: 'Tom Claes', project_title: 'PV', closed: true, deal_closed_at: '2025-01-01' },
    { customer: 'Tom Claes', project_title: 'Batterij', closed: false, deal_closed_at: '2026-01-01' },
    { customer: 'Nico Peeters', project_title: 'Zonnepanelen', closed: true, deal_closed_at: new Date('2026-04-02T00:00:00Z') },
    { customer: 'Jan Mertens', project_title: 'A', closed: true, deal_closed_at: '2025-01-01' },
    { customer: 'Jan Mertens', project_title: 'B', closed: true, deal_closed_at: '2026-01-01' },
  ],
  archived: {
    'Projectarchief A-M': [{ id: 'am1', name: 'Jan Mertens', children: [] }],
    'Projectarchief N-Z': [{ id: 'nz1', name: 'Nico Peeters', children: ['Airco 2023'] }],
  },
});
const by = (id) => items.find((i) => i.folderId === id);
assert.deepStrictEqual([by('f1').action, by('f1').target], ['move', 'Projectarchief A-M/Anke Verleysen']);
assert.strictEqual(by('f2').action, 'running');
assert.strictEqual(by('f3').action, 'nocustomer');
assert.deepStrictEqual([by('f4').action, by('f4').rename, by('f4').existingId, by('f4').target], ['move', 'Zonnepanelen 2026', 'nz1', 'Projectarchief N-Z/Nico Peeters/Zonnepanelen 2026']);
assert.strictEqual(by('f5').action, 'review');

// --- uitvoeren: enkel 'move', archiefmap wordt aangemaakt ---
(async () => {
  const settings = new Map();
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(p[0]) ? [{ value: JSON.parse(JSON.stringify(settings.get(p[0]))) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(p[0], JSON.parse(p[1])); return { rows: [] }; }
      throw new Error('onverwacht ' + sql);
    },
  };
  const calls = [];
  const mover = {
    configured: true, mailbox: 'shared@ecofinity.eu', targetName: 'Lopende projecten',
    _u: (x) => x,
    async _topFolder() { return { id: 'lop' }; },
    async _children(id) { return id === 'lop' ? [{ id: 'f1' }, { id: 'f4' }] : []; },
    graph: { async request(m, url, body) { calls.push([m, url, body]); return m === 'POST' && url === '/mailFolders' ? { id: 'newAM' } : {}; } },
  };
  const a = new MailArchiver({ mover, pool });
  settings.set('mail_archive_plan', { createdAt: new Date().toISOString(), items });
  const r = await a.execute('Steven');
  assert.strictEqual(r.count, 2);
  for (let i = 0; i < 50 && a._running; i += 1) await new Promise((res) => setTimeout(res, 10)); // eslint-disable-line no-await-in-loop
  const plan = settings.get('mail_archive_plan');
  assert.ok(plan.items.find((i) => i.folderId === 'f1').done);
  assert.ok(plan.items.find((i) => i.folderId === 'f4').done);
  assert.ok(calls.some(([m, u, b]) => m === 'POST' && u === '/mailFolders' && b.displayName === 'Projectarchief A-M')); // aangemaakt
  assert.ok(calls.some(([m, u, b]) => m === 'PATCH' && /f4/.test(u) && b.displayName === 'Zonnepanelen 2026'));
  assert.ok(calls.some(([m, u, b]) => m === 'POST' && /f4\/move/.test(u) && b.destinationId === 'nz1'));
  assert.ok(!calls.some(([, u]) => /f2|f3|f5/.test(u))); // nooit lopend/twijfel/geen klant
  console.log('MAIL ARCHIVER TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
