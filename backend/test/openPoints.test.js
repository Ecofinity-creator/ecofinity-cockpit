const assert = require('assert');
const { descriptionBlock, stripBlock, withBlock, matchVisits, MARK_START, OpenPointsService } = require('../src/planning/openPointsService');

(async () => {
  /* ---------- pure functies ---------- */
  const pts = [{ text: 'Afwerkplaat buitenunit', material: 'afwerkplaat 1m', attempts: [] }, { text: 'Isolatie zolder', material: null, attempts: [{ note: 'geen tijd' }] }];
  const block = descriptionBlock(pts);
  assert.ok(block.startsWith(MARK_START));
  assert.ok(block.includes('• Afwerkplaat buitenunit (mee te nemen: afwerkplaat 1m)'));
  assert.ok(block.includes('1× niet opgelost'));
  assert.strictEqual(descriptionBlock([]), '');
  const desc = withBlock('Datum bevestigd door de klant.', block);
  assert.ok(desc.startsWith('Datum bevestigd door de klant.\n\n'));
  // opnieuw toevoegen vervangt het oude blok (geen dubbel blok)
  const again = withBlock(desc, descriptionBlock([pts[0]]));
  assert.strictEqual(again.split(MARK_START).length, 2);
  assert.ok(!again.includes('Isolatie zolder'));
  assert.strictEqual(stripBlock(again), 'Datum bevestigd door de klant.');
  assert.strictEqual(withBlock(again, ''), 'Datum bevestigd door de klant.');
  assert.strictEqual(stripBlock('enkel eigen tekst'), 'enkel eigen tekst');

  const today = '2026-12-07';
  const events = [
    { id: 'e1', title: 'Uitvoering', starts_at: '2026-12-08T08:00:00+00:00', ends_at: '2026-12-08T10:00:00+00:00', links: [{ type: 'contact', id: 'c1' }] },
    { id: 'e2', title: 'Nazicht', starts_at: '2026-12-09T08:00:00+00:00', links: [{ type: 'deal', id: 'd9' }] },
    { id: 'e3', title: 'Langsgaan Familie Peeters', starts_at: '2026-12-10T08:00:00+00:00', links: [] },
    { id: 'e4', title: 'Oud', starts_at: '2026-12-01T08:00:00+00:00', links: [{ type: 'contact', id: 'c1' }] },
    { id: 'e5', title: 'Ander', starts_at: '2026-12-08T08:00:00+00:00', links: [{ type: 'contact', id: 'c2' }] },
  ];
  const m = matchVisits([
    { key: 'contact:c1', customerTlId: 'c1', dealIds: ['d9'], name: 'Jan Janssens' },
    { key: 'naam:familie peeters', customerTlId: null, dealIds: [], name: 'Familie Peeters' },
  ], events, today);
  assert.deepStrictEqual(m.map((x) => `${x.key}>${x.ev.id}`).sort(), ['contact:c1>e1', 'contact:c1>e2', 'naam:familie peeters>e3']);

  /* ---------- met een echte database (enkel lokaal: TEST_DATABASE_URL) ---------- */
  if (!process.env.TEST_DATABASE_URL) { console.log('OPEN POINTS TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM open_points; DELETE FROM open_point_visits; DELETE FROM interventions; DELETE FROM projects WHERE project_id LIKE 'tp%'; DELETE FROM deals WHERE deal_id LIKE 'td%';");
  await pool.query(`INSERT INTO deals (deal_id, customer, title, deal_closed_at, customer_tl_id, customer_tl_type) VALUES
    ('td1','Jan  Janssens','Warmtepomp','2026-10-01','c1','contact'), ('td2','Jan Janssens','Zonnepanelen','2026-10-05','c1','contact'),
    ('td3','Familie Peeters','Airco','2026-10-01', NULL, NULL)`);
  await pool.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code) VALUES
    ('tp1','td1','Warmtepomp','06'), ('tp2','td2','Zonnepanelen','05'), ('tp3','td3','Airco','06')`);

  const calls = [];
  const descs = { e1: 'Uitvoering Jan Janssens', e3: '' };
  const client = {
    call: async (ep, body) => {
      calls.push({ ep, body });
      if (ep === 'deals.info') return { data: { lead: { customer: null } } };
      if (ep === 'events.info') return { data: { id: body.id, description: descs[body.id] || '' } };
      if (ep === 'events.update') { descs[body.id] = body.description; return {}; }
      return {};
    },
    listAll: async () => [{ id: 'u1', email: 'tom@ecofinity.eu' }],
  };
  const sent = [];
  const mailer = { configured: true, from: 'info@ecofinity.eu', send: async (m2) => { sent.push(m2); } };
  const svc = new OpenPointsService({ pool, client, mailer, appUrl: 'https://x/app/' });
  svc._afterChange = () => {}; // in de test expliciet rondes draaien

  const a = await svc.create({ projectId: 'tp1', text: 'Afwerkplaat buitenunit', material: 'afwerkplaat', clientId: 'abcdefgh-1' }, { name: 'Tom' }, 'app');
  assert.strictEqual(a.customerKey, 'contact:c1');
  const dup = await svc.create({ projectId: 'tp1', text: 'Afwerkplaat buitenunit', clientId: 'abcdefgh-1' }, { name: 'Tom' }, 'app');
  assert.ok(dup.duplicate);
  await svc.create({ projectId: 'tp2', text: 'Omvormer instellen' }, { name: 'Steven' });
  const p3 = await svc.create({ projectId: 'tp3', text: 'Condensafvoer afwerken' }, { name: 'Steven' });
  assert.strictEqual(p3.customerKey, 'naam:familie peeters');
  await assert.rejects(svc.create({ projectId: 'tp1', text: ' ' }, null), /Beschrijf/);

  const fp = await svc.forProject('tp1');
  assert.strictEqual(fp.points.length, 1);
  assert.strictEqual(fp.otherProjects.length, 1); // punt van het andere project van dezelfde klant

  // ronde: e1 (morgen, klant c1) en e3 (titel met naam Peeters)
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date(now + 864e5));
  const evs = [
    { id: 'e1', title: 'Uitvoering Jan Janssens', starts_at: `${tomorrow}T08:00:00+00:00`, ends_at: `${tomorrow}T10:00:00+00:00`, links: [{ type: 'contact', id: 'c1' }], attendees: [{ type: 'user', id: 'u1' }] },
    { id: 'e3', title: 'Langsgaan Familie Peeters', starts_at: iso(now + 5 * 864e5), links: [] },
  ];
  const r1 = await svc.syncRound(evs, new Map([['u1', 'Tom']]));
  assert.strictEqual(r1.visits, 2);
  assert.ok(descs.e1.startsWith('Uitvoering Jan Janssens\n\n' + MARK_START), descs.e1);
  assert.ok(descs.e1.includes('Omvormer instellen'));
  const updatesAfter1 = calls.filter((c) => c.ep === 'events.update').length;
  await svc.syncRound(evs, new Map());
  assert.strictEqual(calls.filter((c) => c.ep === 'events.update').length, updatesAfter1, 'geen nieuwe update als de lijst niet wijzigt');

  // mail de avond voordien: enkel vanaf 18 u
  const at = (h) => new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date(now))}T${String(h - 1).padStart(2, '0')}:30:00Z`);
  assert.strictEqual((await svc.remindDue(at(15))).sent, 0);
  const rm = await svc.remindDue(at(19));
  assert.strictEqual(rm.sent, 1);
  assert.deepStrictEqual(sent[0].to, ['tom@ecofinity.eu']);
  assert.ok(sent[0].html.includes('Afwerkplaat buitenunit') && sent[0].html.includes('Mee te nemen'));
  assert.strictEqual((await svc.remindDue(at(20))).sent, 0, 'niet dubbel');

  // afvinken
  const own = (await svc.forProject('tp1')).points[0];
  await assert.rejects(svc.resolve(own.id, { outcome: 'niet-opgelost' }, { name: 'Tom' }), /Waarom/);
  await svc.resolve(own.id, { outcome: 'niet-opgelost', note: 'plaat niet bij' }, { name: 'Tom' });
  assert.strictEqual((await svc.forProject('tp1')).points[0].attempts.length, 1);
  await svc.resolve(own.id, { outcome: 'opgelost' }, { name: 'Tom' });
  const other = (await svc.forProject('tp2')).points[0];
  await svc.resolve(other.id, { outcome: 'opgelost', note: 'ok' }, { name: 'Tom' });
  await svc.refreshDescriptions({ keys: ['contact:c1'] });
  assert.strictEqual(descs.e1, 'Uitvoering Jan Janssens', 'blok weg als alles opgelost is');

  // Peeters: geen bezoek meer -> geen kaart bij Losse werkjes; het punt blijft enkel bij Open punten
  await svc.syncRound([], new Map());
  assert.strictEqual((await pool.query('SELECT count(*)::int AS n FROM interventions')).rows[0].n, 0);
  await svc.resolve(p3.id, { outcome: 'opgelost' }, { name: 'Tom' });
  await svc.syncRound([evs[1]], new Map());
  assert.strictEqual((await pool.query('SELECT count(*)::int AS n FROM open_point_visits')).rows[0].n, 0);

  // overzicht + heropenen
  await svc.resolve(p3.id, { outcome: 'heropen' }, { name: 'Steven' });
  const ov = await svc.overview();
  assert.deepStrictEqual(ov.customers.map((c) => c.customerKey), ['naam:familie peeters']);
  const counts = await svc.countsByProject();
  assert.strictEqual(counts.byProject.get('tp3'), 1);

  /* ---------- "volgende keer niet vergeten" op een werkbon ---------- */
  const cust = { type: 'contact', id: 'c1', name: 'Jan Janssens' };
  const w1 = await svc.saveFromWorkOrder({ workOrderId: 901, customer: cust }, { text: 'Filter nakijken', material: 'ladder' }, { name: 'Tom' });
  assert.strictEqual(w1.customerKey, 'contact:c1');
  await svc.saveFromWorkOrder({ workOrderId: 901, customer: cust }, { text: 'Filter vervangen', material: 'ladder' }, { name: 'Tom' });
  let wp = (await svc.openForKey('contact:c1')).filter((x) => x.source === 'werkbon');
  assert.deepStrictEqual(wp.map((x) => [x.text, x.material, !!x.projectId]), [['Filter vervangen', 'ladder', true]], 'aanpassen = zelfde punt');
  await svc.resolve(w1.id, { outcome: 'opgelost' }, { name: 'Tom' });
  assert.ok((await svc.saveFromWorkOrder({ workOrderId: 901, customer: cust }, { text: 'Filter vervangen', material: 'ladder' }, null)).closed, 'afgevinkt komt niet terug');
  await svc.saveFromWorkOrder({ workOrderId: 902, customer: cust }, { text: '', material: 'dakpannen' }, null);
  assert.strictEqual((await svc.openForKey('contact:c1'))[0].text, 'Materiaal meenemen');
  await svc.saveFromWorkOrder({ workOrderId: 902, customer: cust }, { text: ' ', material: '' }, null);
  assert.strictEqual((await svc.openForKey('contact:c1')).length, 0, 'leeggemaakt = geschrapt');
  // klant zonder project: punt op de klant zelf, en het volgende bezoek wordt herkend
  await svc.saveFromWorkOrder({ workOrderId: 903, customer: { type: 'company', id: 'zz9', name: 'Bakkerij Nieuw' } }, { text: 'Kraan spoelen' }, null);
  await svc.syncRound([{ id: 'e9', title: 'Onderhoud', starts_at: `${tomorrow}T08:00:00+00:00`, links: [{ type: 'company', id: 'zz9' }] }], new Map());
  assert.strictEqual((await svc.forCustomer('company:zz9')).visits.length, 1);
  assert.strictEqual((await svc.forCustomer('company:zz9')).points[0].projectId, null);
  await assert.rejects(svc.saveFromWorkOrder({ workOrderId: 904, customer: null }, { text: 'x' }, null), /geen klant/);
  await pool.query('DELETE FROM open_points; DELETE FROM open_point_visits');
  await pool.end();
  console.log('OPEN POINTS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
