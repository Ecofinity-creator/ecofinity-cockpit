const assert = require('assert');
const { deriveVisitType, typeFromText, reportMissing, requirements, annotateEvents } = require('../src/planning/visitTypes');
const { DEFAULT_TEMPLATES, cleanTemplates, suggestTemplate, cleanAnswers, reportText, buildPdf, toView } = require('../src/planning/visitReportService');
const { redactWeek } = require('../src/planning/agendaService');

// ---------- soort afleiden ----------
const cust = { type: 'contact', id: 'c1', name: 'Familie Peeters' };
const d = (ev, ctx) => (deriveVisitType(ev, ctx) || {}).type;
assert.equal(deriveVisitType({ kind: 'verlof', title: 'Verlof' }), null);
assert.equal(d({ title: 'Plaatsing warmtepomp', customer: cust }, { override: 'taak' }), 'taak', 'handmatig wint');
assert.equal(deriveVisitType({ title: 'x', customer: cust }, { override: 'bezoek' }).source, 'manual');
assert.equal(d({ title: 'Bezoek', customer: cust }, { intervention: true }), 'werk', 'interventie = werk');
assert.equal(d({ title: 'Familie Peeters', customer: cust, dealId: 'd1' }, { projectAppointment: true }), 'werk', 'uitvoering project');
assert.equal(d({ title: 'Familie Peeters', customer: cust }, { activityName: 'Plaatsbezoek' }), 'bezoek', 'activiteitstype');
assert.equal(d({ title: 'Plaatsbezoek zonnepanelen', customer: cust }, {}), 'bezoek', 'plaatsbezoek is geen plaatsing');
assert.equal(d({ title: 'Plaatsing zonnepanelen', customer: cust }, {}), 'werk');
assert.equal(d({ title: 'Onderhoud warmtepomp', customer: cust }, {}), 'werk');
assert.equal(d({ title: 'Nazicht airco', customer: cust }, {}), 'bezoek');
assert.equal(d({ title: 'Overleg leverancier' }, {}), 'taak');
assert.equal(d({ title: 'Magazijn opruimen' }, {}), 'taak');
assert.equal(d({ title: 'Iets' }, {}), 'taak', 'zonder klant = taak');
assert.equal(d({ title: 'Familie Peeters', customer: cust, dealId: 'd1' }, { dealWon: true }), 'werk', 'gewonnen deal');
assert.equal(d({ title: 'Familie Peeters', customer: cust, dealId: 'd1' }, { dealWon: false }), 'bezoek', 'open offerte');
assert.equal(d({ title: 'Familie Peeters', customer: cust }, {}), 'bezoek', 'enkel klant');
assert.equal(typeFromText(''), null);
// klant gekoppeld = standaard bezoek, ook bij een algemene soort afspraak in Teamleader
for (const activityName of ['Meeting', 'Taak', 'Overleg', 'Vergadering']) {
  assert.equal(d({ title: 'Familie Peeters', customer: cust }, { activityName }), 'bezoek', `${activityName} met klant`);
  assert.equal(d({ title: 'Vrijhouden' }, { activityName }), 'taak', `${activityName} zonder klant`);
}
assert.equal(d({ title: 'Bekijken WP', customer: cust, dealId: 'd1' }, { activityName: 'Meeting', dealWon: true }), 'bezoek', 'meeting bij gewonnen deal');
assert.equal(d({ title: 'Plaatsing airco', customer: cust }, { activityName: 'Meeting' }), 'werk', 'titel zegt werk');
assert.equal(d({ title: 'Familie Peeters', customer: cust }, { activityName: 'Telefoongesprek' }), 'taak', 'telefoon blijft taak');
assert.equal(d({ title: 'Intern overleg dossier', customer: cust }, {}), 'taak', 'intern blijft taak');
// aangifte van werken = papierwerk, geen werkbon
for (const title of ['Controle aangiftes van werken', 'Aangifte van werken', 'Aangifte werken', 'Werfmelding']) {
  assert.equal(d({ title }, {}), 'taak', title);
  assert.equal(d({ title, customer: cust }, { activityName: 'Werken' }), 'taak', `${title} met klant`);
}
assert.equal(d({ title: 'Plaatsing zonnepanelen + aangifte van werken', customer: cust }, {}), 'werk', 'echt werk blijft werk');
assert.equal(d({ title: 'Aangifte van werken' }, { override: 'werk' }), 'werk', 'handmatig wint');
assert.equal(d({ title: 'Werken bij Peeters' }, {}), 'werk', 'werken blijft werk');

// ---------- verplichtingen en ontbrekend ----------
assert.deepEqual(requirements('werk'), { report: 'werkbon', lmra: true });
assert.deepEqual(requirements('bezoek'), { report: 'bezoeksverslag', lmra: false });
assert.deepEqual(requirements('taak'), { report: null, lmra: false });
const now = new Date('2026-12-21T16:00:00Z'); // 17:00 in Brussel
assert.equal(reportMissing({ visitType: 'werk', date: '2026-12-21', end: '16:30' }, now), true, 'voorbij zonder werkbon');
assert.equal(reportMissing({ visitType: 'werk', date: '2026-12-21', end: '17:30' }, now), false, 'nog bezig');
assert.equal(reportMissing({ visitType: 'werk', date: '2026-12-21', end: '16:30', report: true }, now), false);
assert.equal(reportMissing({ visitType: 'taak', date: '2026-12-21', end: '09:00' }, now), false, 'taak heeft geen verslag');
assert.equal(reportMissing({ visitType: 'bezoek', date: '2026-12-01', end: '09:00' }, now), false, 'van voor de invoering');
assert.equal(reportMissing({ visitType: 'bezoek', date: '2026-12-20', endDate: '2026-12-22', end: '09:00' }, now), false, 'meerdaags: pas na de laatste dag');

// ---------- afgeschermde agenda: soort blijft, inhoud weg ----------
const red = redactWeek({ events: [{ id: 'e1', userIds: ['s'], title: 'Geheim', customer: cust, visitType: 'bezoek', report: false, reportMissing: true }], leave: [] }, { privateIds: new Set(['s']), mine: [] });
assert.equal(red.events[0].title, 'Bezet');
assert.equal(red.events[0].reportMissing, true);

// ---------- sjablonen ----------
assert.ok(DEFAULT_TEMPLATES.templates.length >= 4);
assert.doesNotThrow(() => cleanTemplates(DEFAULT_TEMPLATES));
const ct = cleanTemplates({ templates: [{ label: 'Bezoek bij architect', fields: [{ label: 'Wat?', type: 'textarea', required: true }, { label: 'Wat?', type: 'yesno' }] }] });
assert.equal(ct.templates[0].key, 'bezoek-bij-architect');
assert.notEqual(ct.templates[0].fields[0].id, ct.templates[0].fields[1].id, 'unieke vraagcodes');
assert.throws(() => cleanTemplates({ templates: [] }), /Minstens één/);
assert.throws(() => cleanTemplates({ templates: [{ label: 'A', fields: [{ label: 'Keuze', type: 'choice', options: ['x'] }, { label: 't', type: 'text' }] }] }), /twee keuzes/);
assert.throws(() => cleanTemplates({ templates: [{ label: 'A', fields: [{ label: 'ok?', type: 'yesno' }] }] }), /tekstvak/);
assert.throws(() => cleanTemplates({ templates: [{ label: 'A', key: 'x', fields: [{ label: 't', type: 'text' }] }, { label: 'B', key: 'x', fields: [{ label: 't', type: 'text' }] }] }), /Dubbele/);

const keys = DEFAULT_TEMPLATES.templates.map((t) => t.key);
assert.equal(suggestTemplate({ title: 'Plaatsbezoek warmtepomp', customer: cust }, { keys }), 'plaatsbezoek');
assert.equal(suggestTemplate({ title: 'Familie Peeters', customer: cust, dealId: 'd1' }, { dealWon: false, keys }), 'opvolging');
assert.equal(suggestTemplate({ title: 'Familie Peeters', customer: cust, dealId: 'd1' }, { dealWon: true, keys }), 'nazicht');
assert.equal(suggestTemplate({ title: 'Familie Peeters', customer: cust }, { keys }), 'plaatsbezoek');
assert.equal(suggestTemplate({ title: 'Iets' }, { keys }), 'algemeen');
assert.equal(suggestTemplate({ title: 'Plaatsbezoek' }, { keys: ['eigen'] }), 'eigen', 'eigen sjablonen');

const opv = DEFAULT_TEMPLATES.templates.find((t) => t.key === 'opvolging');
assert.throws(() => cleanAnswers(opv, { samenvatting: 'x' }), /Reactie van de klant/);
const ans = cleanAnswers(opv, { reactie: 'Twijfelt', samenvatting: '  Prijs te hoog, wil batterij erbij  ', volgende: 'Offerte aanpassen', opvolgdatum: '2027-01-05', vragen: '' });
assert.equal(ans.summary, 'Prijs te hoog, wil batterij erbij');
assert.equal(ans.fields.find((x) => x.id === 'reactie').value, 'Twijfelt');
assert.equal(ans.fields.find((x) => x.id === 'vragen').value, null);
assert.throws(() => cleanAnswers(opv, { reactie: 'Misschien', samenvatting: 'x', volgende: 'Klant bestelt' }), /Reactie/, 'onbekende keuze');
const txt = reportText(ans.fields);
assert.ok(/Nieuwe opvolgdatum: 05\/01\/2027/.test(txt));
assert.ok(/Wat werd er besproken en afgesproken\?:\nPrijs te hoog/.test(txt));

(async () => {
  const pdf = await buildPdf(toView({ id: 3, event_id: 'L1', template_key: 'opvolging', template_label: 'Opvolging offerte', fields: ans.fields, summary: ans.summary, work_date: '2026-12-21', customer_name: 'Familie Peeters', created_by: 'Steven', created_at: new Date() }), {});
  assert.equal(pdf.slice(0, 4).toString(), '%PDF');

  // annotateEvents met een nep-database
  const q = async (sql) => {
    if (/agenda_event_types/.test(sql)) return { rows: [{ event_id: 'e3', visit_type: 'taak' }] };
    if (/FROM interventions/.test(sql)) return { rows: [{ event_id: 'e2' }] };
    if (/agenda_event_done/.test(sql)) return { rows: [{ event_id: 'e3', done: true, set_by: 'Steven' }, { event_id: 'e4', done: true, set_by: 'Steven' }] };
    if (/FROM deals/.test(sql)) return { rows: [{ deal_id: 'won' }] };
    if (/FROM visit_reports/.test(sql)) return { rows: [{ id: 9, event_id: 'e1' }] };
    return { rows: [] };
  };
  const evs = [
    { id: 'e1', title: 'Familie A', customer: cust, dealId: 'open', date: '2026-12-21', end: '10:00' },
    { id: 'e2', title: 'Storing', customer: cust, date: '2026-12-21', end: '10:00' },
    { id: 'e3', title: 'Plaatsing', customer: cust, date: '2026-12-21', end: '10:00' },
    { id: 'e4', title: 'Familie B', customer: cust, dealId: 'won', date: '2026-12-21', end: '10:00', workOrder: false },
    { id: 'v', kind: 'verlof', title: 'Verlof' },
  ];
  await annotateEvents(q, evs, { now });
  assert.equal(evs[0].visitType, 'bezoek'); assert.equal(evs[0].report, true); assert.equal(evs[0].visitReportId, 9);
  assert.equal(evs[1].visitType, 'werk'); assert.equal(evs[1].reportMissing, true);
  assert.equal(evs[2].visitType, 'taak'); assert.equal(evs[2].visitTypeSource, 'manual'); assert.equal(evs[2].reportMissing, false);
  assert.equal(evs[2].done, true, 'taak klaar gezet'); assert.equal(evs[2].doneBy, 'Steven');
  assert.equal(evs[3].visitType, 'werk'); assert.equal(evs[3].done, undefined, 'klaar zetten telt enkel bij een taak');
  assert.equal(evs[4].visitType, undefined);

  /* ---------- met een echte database (enkel lokaal: TEST_DATABASE_URL) ---------- */
  if (!process.env.TEST_DATABASE_URL) { console.log('VISIT REPORT TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg');
  const { VisitReportService } = require('../src/planning/visitReportService');
  const { WorkOrderService } = require('../src/workorders/workOrderService');
  const { AgendaService } = require('../src/planning/agendaService');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM visit_reports; DELETE FROM agenda_event_types; DELETE FROM agenda_event_done; DELETE FROM report_reminders; DELETE FROM work_orders; DELETE FROM agenda_local_events; DELETE FROM site_assessments WHERE client_id LIKE 'vrt-%'; DELETE FROM deals WHERE deal_id LIKE 'vd%'; DELETE FROM settings WHERE key = 'visit_report_templates'");
  await pool.query("INSERT INTO agenda_members (id, name) VALUES (9901, 'Koen') ON CONFLICT (id) DO NOTHING");
  const source = { list: async () => [], notDoneIds: async () => new Set(), users: async () => [], activityTypes: async () => [], dayOffTypes: async () => [], daysOff: async () => [], customerNames: async () => new Map() };
  const agenda = new AgendaService({ pool, source });
  const workOrders = new WorkOrderService({ pool, getAgenda: () => agenda });
  const notes = []; const visits = [];
  const reports = new VisitReportService({ pool, workOrders, getAgenda: () => agenda, notes: { addDealNote: async (id, t) => notes.push([id, t]) },
    quoteVisits: { register: async (eventId, body) => { visits.push([eventId, body]); return { ok: true, done: body.dealIds, errors: [] }; } } });
  const mk = async (title, extra = {}) => (await agenda.create({ title, date: '2026-12-21', start: '08:00', end: '09:00', userIds: ['x9901'], ...extra }, 'test')).id;
  const bezoek = await mk('Opvolging offerte', { customer: { type: 'contact', id: 'c1', name: 'Familie Peeters' }, dealId: 'vd-open' });
  const werk = await mk('Plaatsing laadpaal', { customer: { type: 'contact', id: 'c2', name: 'Familie Maes' }, dealId: 'vd-won' });
  const taak = await mk('Magazijn opruimen');
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at) VALUES ('vd-won', 'Familie Maes', 'Laadpaal', '2026-12-01')");

  const fe = await reports.forEvent(bezoek);
  assert.equal(fe.event.visitType, 'bezoek');
  assert.equal(fe.suggestedTemplate, 'opvolging');
  assert.equal(fe.report, null);
  await assert.rejects(reports.save(werk, { templateKey: 'algemeen', values: { samenvatting: 'x' } }), /werkbon/);
  await assert.rejects(reports.save(taak, { templateKey: 'algemeen', values: { samenvatting: 'x' } }), /taak/);
  const saved = await reports.save(bezoek, { templateKey: 'opvolging', values: { reactie: 'Positief', samenvatting: 'Klant bestelt volgende week', volgende: 'Klant bestelt', opvolgdatum: '2026-12-28' } }, { name: 'Steven', role: 'admin' });
  assert.equal(saved.created, true);
  assert.equal(visits.length, 1, 'open offerte + opvolging = offerte-opvolging');
  assert.equal(visits[0][1].followDate, '2026-12-28');
  assert.equal(notes.length, 0);
  // ongewijzigd opnieuw bewaren -> niets opnieuw naar Teamleader
  await reports.save(bezoek, { templateKey: 'opvolging', values: { reactie: 'Positief', samenvatting: 'Klant bestelt volgende week', volgende: 'Klant bestelt', opvolgdatum: '2026-12-28' } }, { name: 'Steven' });
  assert.equal(visits.length, 1);
  const again = await reports.forEvent(bezoek);
  assert.equal(again.report.templateKey, 'opvolging');
  assert.ok(again.report.followUpAt);

  // soort wijzigen ("Toch gewerkt") en terug naar automatisch
  const st = await reports.setType(taak, 'werk', { name: 'Koen' });
  assert.equal(st.visitType, 'werk'); assert.equal(st.visitTypeSource, 'manual');
  const st2 = await reports.setType(taak, null, { name: 'Koen' });
  assert.equal(st2.visitType, 'taak'); assert.equal(st2.visitTypeSource, 'auto');
  await assert.rejects(reports.setType(taak, 'feest', null), /bezoek, werk of taak/);

  // taak klaar / terug open; werk en bezoek niet
  const taskDone = async () => (await agenda.week('2026-12-21', '2026-12-21')).events.find((e) => e.id === taak).done;
  assert.ok(!(await taskDone()));
  assert.deepEqual(await reports.setDone(taak, true, { name: 'Koen' }), { ok: true, done: true, doneBy: 'Koen' });
  assert.equal(await taskDone(), true, 'meteen zichtbaar, ook met cache');
  assert.equal((await reports.forEvent(taak)).event.done, true);
  await reports.setDone(taak, false, { name: 'Koen' });
  assert.equal(await taskDone(), false);
  await reports.setDone(taak, true, { name: 'Koen' });
  await assert.rejects(reports.setDone(werk, true, null), /werkbon/);
  await assert.rejects(reports.setDone(bezoek, true, null), /bezoeksverslag/);
  await assert.rejects(reports.setDone(taak, 'ja', null), /klaar/);

  // week: soort + verslag
  const wk = await agenda.week('2026-12-21', '2026-12-21', { fresh: true });
  const by = new Map(wk.events.map((e) => [e.id, e]));
  assert.equal(by.get(bezoek).report, true);
  assert.equal(by.get(werk).visitType, 'werk');
  assert.equal(by.get(werk).report, false);

  // werkbon op een bezoek -> soort Werk
  await reports.setType(bezoek, 'bezoek', null);
  const extra = await mk('Familie Janssens', { customer: { type: 'contact', id: 'c3', name: 'Familie Janssens' } });
  assert.equal((await reports.forEvent(extra)).event.visitType, 'bezoek');
  await workOrders.saveForEvent(extra, { text: 'Toch iets hersteld', hours: 1 }, { name: 'Koen' });
  assert.equal((await reports.forEvent(extra)).event.visitType, 'werk');

  // LMRA bij een afspraak (zonder project)
  const lm = await workOrders.lmraFor([{ id: werk, date: '2026-12-21', dealId: 'vd-won' }]);
  assert.equal(lm.size, 0);
  await pool.query(`INSERT INTO site_assessments (client_id, project_id, event_id, result, performed_at) VALUES ('vrt-1', NULL, $1, 'ok', '2026-12-21T08:10:00+01:00')`, [werk]);
  const lm2 = await workOrders.lmraFor([{ id: werk, date: '2026-12-21', dealId: 'vd-won' }]);
  assert.ok(lm2.get(werk));
  const apps = await workOrders.appointments({ mine: false, from: '2026-12-21', to: '2026-12-21' });
  const aw = apps.find((x) => x.eventId === werk);
  assert.equal(aw.visitType, 'werk'); assert.ok(aw.lmraId);

  // ontbrekende verslagen + herinnering
  const miss = await reports.missing({ now: new Date('2026-12-21T18:00:00Z') });
  assert.deepEqual(miss.map((x) => x.eventId).sort(), [werk].sort(), 'enkel werk zonder werkbon (bezoek heeft verslag, taak niets, extra heeft werkbon)');
  assert.equal(miss[0].needs, 'werkbon');
  await pool.query("INSERT INTO users (name, email, role, active, password_hash) VALUES ('Koen', 'koen@ecofinity.eu', 'user', TRUE, 'x') ON CONFLICT DO NOTHING").catch(() => {});
  await pool.query("UPDATE agenda_members SET user_id = (SELECT id FROM users WHERE email = 'koen@ecofinity.eu') WHERE id = 9901").catch(() => {});
  const sent = [];
  reports.mailService = { configured: true, mailer: { send: async (m) => sent.push(m) } };
  reports.ccEmail = 'steven@ecofinity.eu';
  const realDay = reports.getAgenda;
  reports.getAgenda = () => ({ ...agenda, week: (f, t) => (f <= '2026-12-21' && t >= '2026-12-21' ? agenda.week('2026-12-21', '2026-12-21') : { events: [] }), lookups: () => agenda.lookups(), invalidate: () => {} });
  const at = async (iso) => { const n = sent.length; await reports.runReminders({ now: new Date(iso) }); return sent.length - n; };
  assert.equal(await at('2026-12-21T18:30:00Z'), 0, 'niet meer de avond zelf');
  assert.equal(await at('2026-12-22T05:30:00Z'), 0, 'niet voor 7:30');
  assert.equal(await at('2026-12-22T07:30:00Z'), 1, 'de ochtend nadien'); assert.equal(await at('2026-12-22T08:30:00Z'), 0, 'niet twee keer');
  assert.deepEqual(sent.at(-1).to, ['koen@ecofinity.eu']); assert.ok(!sent.at(-1).cc && /werkbon ontbreekt/.test(sent.at(-1).html));
  reports._remDay = null; assert.equal(await at('2026-12-22T09:00:00Z'), 0, 'ook niet na een herstart');
  assert.equal(await at('2026-12-25T07:30:00Z'), 0, 'na vier dagen nog niet');
  const okMail = reports.mailService; reports.mailService = { configured: true, mailer: { send: async () => { throw new Error('storing'); } } };
  assert.equal(await at('2026-12-26T07:30:00Z'), 0); reports.mailService = okMail;
  assert.equal(await at('2026-12-26T07:40:00Z'), 1, 'na 5 dagen; mislukte mail opnieuw geprobeerd');
  assert.deepEqual(sent.at(-1).cc, ['steven@ecofinity.eu']); assert.match(sent.at(-1).subject, /Tweede herinnering/); assert.match(sent.at(-1).html, /21\/12\/2026/);
  assert.equal(await at('2027-01-01T07:30:00Z'), 0, 'niet elke dag'); assert.equal(await at('2027-01-02T07:30:00Z'), 1, 'daarna elke week'); assert.deepEqual(sent.at(-1).cc, ['steven@ecofinity.eu']);
  assert.equal(await at('2027-03-01T07:30:00Z'), 1, 'ook na meer dan 42 dagen');
  // niemand met een e-mailadres: na 5 dagen naar Steven zelf
  await pool.query('DELETE FROM report_reminders'); const em = reports._emails; reports._emails = async () => [];
  assert.equal(await at('2026-12-23T07:30:00Z'), 0); assert.equal(await at('2026-12-27T07:30:00Z'), 1); assert.deepEqual([sent.at(-1).to, sent.at(-1).cc], [['steven@ecofinity.eu'], undefined]);
  reports._emails = em; reports.getAgenda = realDay;

  // sjablonen bewaren
  await assert.rejects(reports.saveTemplates(DEFAULT_TEMPLATES, { role: 'user' }), /supervisors/);
  const sv = await reports.saveTemplates({ templates: [{ label: 'Kort', fields: [{ label: 'Verslag', type: 'textarea', required: true }] }] }, { name: 'Steven', role: 'admin' });
  assert.equal(sv.version, 2);
  assert.equal((await reports.templates()).templates[0].key, 'kort');
  await reports.resetTemplates({ role: 'admin' });
  assert.equal((await reports.templates()).templates.length, DEFAULT_TEMPLATES.templates.length);

  // id verandert (cockpit -> Teamleader): soort en verslag verhuizen mee
  await reports.setType(taak, 'bezoek', null);
  agenda.source.create = async () => 'tl-new-0001';
  agenda.source.client = { call: async () => ({ data: { attendees: [] } }) };
  await agenda.update(taak, { title: 'Magazijn opruimen', date: '2026-12-21', start: '08:00', end: '09:00', userIds: ['u-tl', 'x9901'], activityTypeId: 'at1' }, 'test');
  const moved = await pool.query("SELECT visit_type FROM agenda_event_types WHERE event_id = 'tl-new-0001'");
  assert.equal(moved.rows[0].visit_type, 'bezoek');
  assert.equal((await pool.query("SELECT done FROM agenda_event_done WHERE event_id = 'tl-new-0001'")).rows[0].done, true, 'klaar verhuist mee');

  await pool.end();
  console.log('VISIT REPORT TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
