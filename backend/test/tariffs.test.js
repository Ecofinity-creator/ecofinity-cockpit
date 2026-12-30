const assert = require('assert');
const { cleanTariffs, tariffText, getTariffs, saveTariffs, DEFAULTS } = require('../src/regie/tariffs');
const { mailText, AppointmentNotices } = require('../src/planning/appointmentNotices');
const T = require('../src/mail/mailTemplates');

assert.deepStrictEqual(cleanTariffs({ rate: '70,5', kmPrice: 0 }), { rate: 70.5, kmPrice: 0, travelRate: 30, minHours: 1 });
for (const bad of [{ rate: 0 }, { rate: 'x' }, { kmPrice: -1 }, { minHours: 99 }]) assert.throws(() => cleanTariffs(bad), (e) => e.status === 400);
const txt = tariffText(DEFAULTS);
assert.match(txt, /exclusief btw/); assert.match(txt, /€ 65 per uur per technieker, met een minimum van 1 uur per technieker/); assert.match(txt, /€ 1 per km, heen en terug vanaf Michelbeke/); assert.match(txt, /€ 30 per uur per technieker/);
assert.ok(!/minimum/.test(tariffText({ ...DEFAULTS, minHours: 0 })));
// onderaan, of op {tarieven}; geen regie: niets, en geen leeg veld
const v = { aanspreking: 'Beste', afspraak: 'x', afspraakdatum: 'd', uur: '', vorigeafspraak: null };
assert.ok(mailText(T.DEFAULT_TEMPLATES.afs, v, DEFAULTS).body.endsWith('apart aangerekend.'));
assert.strictEqual(mailText({ subject: 's', body: 'A\n\n{tarieven}\n\nB' }, v, DEFAULTS).body.split('in regie').length, 2);
assert.strictEqual(mailText({ subject: 's', body: 'A\n\n{tarieven}\n\nB' }, v, null).body, 'A\n\nB');

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('TARIFFS TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const { RegieService } = require('../src/regie/regieService'); const { RegieProjectService } = require('../src/regie/regieProjectService'); const { InterventionService } = require('../src/interventions/interventionService');
  const ProjectsRepo = require('../src/db/repositories/projectsRepo'); const SE = require('../src/sync/syncEngine'); const SyncEngine = SE.SyncEngine || SE;
  const wipe = async () => { for (const q of ["DELETE FROM settings WHERE key IN ('regie_tarieven','regie_defaults')", "DELETE FROM work_orders WHERE customer_id = 'tar-c'", "DELETE FROM agenda_event_project WHERE event_id LIKE 'tar-%'", "DELETE FROM appointment_notices WHERE event_id LIKE 'tar-%'", "DELETE FROM interventions WHERE customer_id = 'tar-c'",
    "DELETE FROM project_regie WHERE project_id IN (SELECT p.project_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE d.customer_id = 'tar-c')", "DELETE FROM deals WHERE customer_id = 'tar-c'", "DELETE FROM tickets WHERE customer_id = 'tar-c'"]) await pool.query(q); };
  await wipe();
  const client = { call: async (ep) => (ep === 'contacts.info' ? { data: { first_name: 'An', last_name: 'Test', emails: [{ type: 'primary', email: 'an@test.be' }], telephones: [] } } : { data: {} }), listAll: async () => [] };
  const projectsRepo = new ProjectsRepo(pool); const syncEngine = new SyncEngine({ dealsApi: {}, projectsApi: {}, dealsRepo: {}, projectsRepo, settingsRepo: { getPhaseAliases: async () => [] } });
  const regie = new RegieService({ pool, client, timeService: { userList: async () => [] }, workOrders: {}, routes: { between: async () => ({ km: 10, min: 15, source: 'Google Maps' }) } });
  const rps = new RegieProjectService({ pool, projectsRepo, syncEngine, client });
  const iv = new InterventionService({ pool, client });

  assert.deepStrictEqual(await getTariffs(pool), DEFAULTS); await saveTariffs(pool, { rate: 70 }); assert.strictEqual((await getTariffs(pool)).rate, 70);
  const mk = (x) => rps.create({ customerId: 'tar-c', customer: { type: 'contact', id: 'tar-c' }, title: 'Regie test', vat: 0.21, stage: 'gepland', ...x }, 'S');
  await assert.rejects(mk({ rates: { rate: 'gek' } }), (e) => e.status === 400);
  const p = await mk({}); const q = await mk({ rates: { rate: 80, kmPrice: 1, travelRate: 30, minHours: 2 } });
  await saveTariffs(pool, { rate: 99 }); // latere wijziging raakt bestaande projecten niet
  assert.deepStrictEqual((await regie.tariffsFor(p.dealId)).rates, { rate: 70, kmPrice: 1, travelRate: 30, minHours: 1 }); assert.strictEqual((await regie.tariffsFor(q.dealId)).rates.rate, 80);
  assert.strictEqual(await regie.tariffsFor('gewone-deal'), null);
  await regie.setTariffs(p.dealId, { rate: 75 }, 'S'); const st = await regie.state(p.projectId); assert.deepStrictEqual([st.rate, st.mode, st.vat, st.minHours], [75, 'volledig', 0.21, 1], 'btw en regievorm blijven');

  // mail: tarieven van het project, en bijgehouden wat de klant las
  const sent = []; const mailService = { configured: true, mailer: { send: async (m) => sent.push(m) }, listTemplates: async () => [], getSettings: async () => ({}), _compose: async (b) => ({ html: b }), constructor: { bccList: () => [] }, _recipient: async () => ({ emails: ['an@test.be'], aanspreking: 'Beste An', deal: { title: 'Regie test', lead: { customer: { type: 'contact', id: 'tar-c' } } } }) };
  const n = new AppointmentNotices({ pool, client, mailService, whatsapp: null, regie });
  const ev = { title: 'Herstelling', date: '2027-01-05', endDate: '2027-01-05', start: '08:00', end: '09:00', customer: { type: 'contact', id: 'tar-c' }, dealId: p.dealId };
  assert.match((await n.preview({ ...ev, dealId: null }, { rates: { rate: 88 } })).body, /€ 88 per uur/); assert.match((await n.preview(ev)).body, /€ 75 per uur/); assert.strictEqual(sent.length, 0, 'voorbeeld verstuurt niets');
  assert.ok((await n.notify('tar-e1', ev, { mail: true, author: 'S' })).mail.sent); assert.match(sent[0].html, /€ 75 per uur/);
  const told = (await regie.tariffsFor(p.dealId)).told; assert.deepStrictEqual([told.to, told.rates.rate], ['an@test.be', 75]);
  assert.ok(!/regie, aan/.test((await n.preview({ ...ev, dealId: null })).body));

  // betalende interventie -> regieproject: geen eigen factuur, werkbon op het regieproject en op de dag van het bezoek
  const id = (await pool.query("INSERT INTO interventions (customer_type, customer_id, customer_name, description, kind, billing, project_id) VALUES ('contact','tar-c','An Test','Storing','interventie','betalend','installatie-1') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO agenda_event_project (event_id, deal_id) VALUES ('tar-e2', $1)", [q.dealId]);
  await iv.linkEvent(id, 'tar-e2', { date: '2026-12-28', start: '08:00', end: '09:00', dealId: q.dealId, userNames: ['Arne A', 'Jan B'] }, 'S'); assert.strictEqual((await iv.get(id)).billing, 'regie');
  const r = await iv.saveWorkOrder(id, { text: 'Hersteld', hours: 1, author: 'Arne' }, { sendReport: false }); assert.strictEqual(r.invoice, undefined);
  const w = (await pool.query("SELECT project_id, work_date::text AS d, technicians FROM work_orders WHERE intervention_id = $1", [id])).rows; assert.deepStrictEqual(w, [{ project_id: q.projectId, d: '2026-12-28', technicians: 'Arne A, Jan B' }]);
  const part = await regie.part(q.projectId); assert.deepStrictEqual(part.lines.filter((l) => /Werkuren/.test(l.description)).map((l) => [l.quantity, l.amount]), [[2, 80], [2, 80]], 'minimum 2 uur per technieker');
  // garantie
  const g = (await pool.query("INSERT INTO interventions (customer_type, customer_id, customer_name, description, kind) VALUES ('contact','tar-c','An Test','X','interventie') RETURNING id")).rows[0].id;
  await iv.linkEvent(g, 'tar-e3', { date: '2026-12-28', dealId: null, warranty: true }, 'S'); assert.strictEqual((await iv.get(g)).billing, 'garantie');
  await wipe(); await pool.end(); console.log('TARIFFS TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
