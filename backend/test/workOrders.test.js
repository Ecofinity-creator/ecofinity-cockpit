const assert = require('assert');
const { WorkOrderService, buildPdf, listFilters, toView, technicianNames, isMine } = require('../src/workorders/workOrderService');

// filters
assert.deepEqual(listFilters({ from: '2026-12-01', to: '2026-12-14', source: 'planning', q: ' Jan% ', limit: '5000' }),
  { from: '2026-12-01', to: '2026-12-14', source: 'planning', search: 'Jan', limit: 1000, followUp: false });
assert.equal(listFilters({ source: 'teamleader', from: '14/12' }).source, null);
assert.equal(listFilters({ from: '14/12' }).from, null);
assert.throws(() => listFilters({ from: '2026-12-14', to: '2026-12-01' }), /voor het begin/);

// namen en "mijn afspraken"
const people = [{ id: 'u1', name: 'Arne Claeys', email: 'arne@ecofinity.eu' }, { id: 'u2', name: 'Jeffrey Smet', email: 'jeffrey@ecofinity.eu' }, { id: 'x3', name: 'Koen', userId: 9 }];
assert.equal(technicianNames(['u1', 'x3', 'onbekend'], people), 'Arne Claeys, Koen');
assert.equal(technicianNames([], people), null);
assert.equal(isMine({ userIds: ['u1'] }, { email: 'ARNE@ecofinity.eu' }, people), true);
assert.equal(isMine({ userIds: ['u2'] }, { email: 'arne@ecofinity.eu', name: 'Arne Claeys' }, people), false);
assert.equal(isMine({ userIds: ['x3'] }, { id: 9, name: 'iemand anders' }, people), true, 'extra teamlid via cockpitlogin');
assert.equal(isMine({ userIds: ['u2'] }, { name: 'jeffrey  smet' }, people), true, 'op naam');
assert.equal(isMine({ userIds: ['u1'] }, null, people), false);

// weergave
const v = toView({ id: 7, source: 'planning', event_id: 'L3', work_date: new Date('2026-12-13T12:00:00Z'), text: 'x', hours: '1.50', travel: true, materials: [{ desc: 'a', qty: 2 }], follow_up: false, signature_png: 'data:image/png;base64,AA==' });
assert.equal(v.ref, 'WB-0007');
assert.equal(v.date, '2026-12-13');
assert.equal(v.hours, 1.5);
assert.equal(v.hasSignature, true);
assert.equal(v.signaturePng, undefined, 'handtekening-data niet in de lijst');

(async () => {
  // pdf
  const pdf = await buildPdf({ ...v, customer: 'Familie Peeters', title: 'Onderhoud warmtepomp', technicians: 'Arne', createdBy: 'Arne', createdAt: new Date().toISOString(), followUp: true },
    { signaturePng: null, intervention: { description: 'Foutcode E12', device_brand: 'Daikin' } });
  assert.equal(pdf.slice(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 1500);

  /* ---------- met een echte database (enkel lokaal: TEST_DATABASE_URL) ---------- */
  if (!process.env.TEST_DATABASE_URL) { console.log('WORK ORDER TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM work_orders; DELETE FROM agenda_local_events; DELETE FROM interventions; DELETE FROM projects WHERE project_id LIKE 'wp%'; DELETE FROM deals WHERE deal_id LIKE 'wd%';");
  await pool.query("INSERT INTO deals (deal_id, customer, title, deal_closed_at) VALUES ('wd1','Familie Peeters','Warmtepomp','2026-10-01')");
  await pool.query("INSERT INTO projects (project_id, deal_id, project_title, current_phase_code) VALUES ('wp1','wd1','L/W warmtepomp','05')");
  const loc = (await pool.query(`INSERT INTO agenda_local_events (kind, title, start_date, end_date, start_time, end_time, member_ids, customer, deal_id)
    VALUES ('afspraak','Plaatsing warmtepomp','2026-12-13','2026-12-13','08:00','16:00','{}','{"type":"contact","id":"c1","name":"Familie Peeters"}','wd1') RETURNING id`)).rows[0].id;
  const tlEvent = { id: 'tl-event-0001', title: 'Onderhoud', starts_at: '2026-12-14T08:00:00+00:00', ends_at: '2026-12-14T10:00:00+00:00',
    attendees: [{ type: 'user', id: 'u1' }], links: [{ type: 'contact', id: 'c2' }] };
  const agenda = {
    source: { client: { call: async (m, b) => { assert.equal(m, 'events.info'); if (b.id !== tlEvent.id) { const e = new Error('nf'); e.status = 404; throw e; } return { data: tlEvent }; } } },
    lookups: async () => ({ users: people }),
    _fillNames: async (items) => { for (const it of items) if (it.customer && !it.customer.name) it.customer.name = 'Jan Teamleader'; },
    week: async () => ({ events: [{ id: tlEvent.id, title: 'Onderhoud', date: '2026-12-14', start: '09:00', end: '11:00', userIds: ['u1'], customer: { name: 'Jan Teamleader' } },
      { id: `L${loc}`, title: 'Plaatsing', date: '2026-12-13', start: '08:00', userIds: ['u2'], customer: { name: 'Familie Peeters' }, dealId: 'wd1' }] }),
    invalidate: () => {},
  };
  const svc = new WorkOrderService({ pool, getAgenda: () => agenda });

  // afspraak in de cockpit: project via de deal
  const f = await svc.forEvent(`L${loc}`);
  assert.equal(f.event.customer, 'Familie Peeters');
  assert.equal(f.event.projectId, 'wp1');
  assert.equal(f.workOrder, null);
  const s1 = await svc.saveForEvent(`L${loc}`, { text: 'Warmtepomp geplaatst', hours: '7,5', materials: [{ desc: 'Leidingset', qty: 1 }], signaturePng: 'data:image/png;base64,iVBORw0KGgo=', signatureName: 'Peeters' }, { name: 'Arne Claeys', role: 'user' });
  assert.equal(s1.created, true);
  // aanvullen: zelfde werkbon, handtekening blijft
  const s2 = await svc.saveForEvent(`L${loc}`, { text: 'Warmtepomp geplaatst en opgestart', hours: 8 }, { name: 'Jeffrey Smet', role: 'user' });
  assert.equal(s2.id, s1.id);
  assert.equal(s2.created, false);
  const w = await svc.get(s1.id);
  assert.equal(w.text, 'Warmtepomp geplaatst en opgestart');
  assert.equal(w.hours, 8);
  assert.equal(w.hasSignature, true);
  assert.equal(w.createdBy, 'Arne Claeys');
  assert.equal(w.updatedBy, 'Jeffrey Smet');
  assert.equal(w.projectTitle, 'L/W warmtepomp');

  // Teamleader-afspraak
  const s3 = await svc.saveForEvent(tlEvent.id, { text: 'Filter gereinigd', hours: 1, travel: true }, { name: 'Arne Claeys' });
  const w3 = await svc.get(s3.id);
  assert.equal(w3.customer, 'Jan Teamleader');
  assert.equal(w3.technicians, 'Arne Claeys');
  assert.equal(w3.date, '2026-12-14');
  await assert.rejects(svc.saveForEvent('onbestaand-event', { text: 'x' }), /niet gevonden/);
  await assert.rejects(svc.saveForEvent('<script>', { text: 'x' }), /Ongeldige afspraak/);

  // afspraak van een interventie -> werkbon via de interventie
  await pool.query("INSERT INTO interventions (customer_name, description, event_id) VALUES ('Jan', 'lek', 'tl-event-0001')");
  await assert.rejects(svc.saveForEvent(tlEvent.id, { text: 'x' }), /interventie INT-/);

  // interventie-werkbon via InterventionService komt ook in het overzicht (elke werkbon apart)
  const { InterventionService } = require('../src/interventions/interventionService');
  const ivs = new InterventionService({ pool, client: null, mailService: null, billing: null });
  const ivId = (await pool.query("INSERT INTO interventions (kind, customer_name, description, status) VALUES ('interventie','Piet','Geen warm water','ingepland') RETURNING id")).rows[0].id;
  await ivs.saveWorkOrder(ivId, { text: 'Eerste bezoek', followUp: true }, { user: { name: 'Peter' }, sendReport: false, invoice: false });
  await new Promise((r) => setTimeout(r, 5));
  await ivs.saveWorkOrder(ivId, { text: 'Opgelost' }, { user: { name: 'Peter' }, sendReport: false, invoice: false });
  const ivRows = await svc.list({ source: 'interventie', q: 'Piet' });
  assert.deepEqual(ivRows.map((r) => r.text).sort(), ['Eerste bezoek', 'Opgelost']);

  // overzicht + filters
  assert.equal((await svc.list({})).length, 4);
  assert.equal((await svc.list({ source: 'planning' })).length, 2);
  assert.equal((await svc.list({ from: '2026-12-14', to: '2026-12-14', source: 'planning' })).length, 1);
  assert.equal((await svc.list({ q: 'peeters' })).length, 1);
  assert.equal((await svc.list({ followUp: '1' })).length, 1);

  // app: mijn afspraken
  const mine = await svc.appointments({ user: { email: 'arne@ecofinity.eu' } });
  assert.deepEqual(mine.map((a) => a.eventId), [tlEvent.id]);
  assert.equal(mine[0].interventionId > 0, true);
  const all = await svc.appointments({ user: { email: 'arne@ecofinity.eu' }, mine: false });
  assert.equal(all.find((a) => a.eventId === `L${loc}`).workOrderId, s1.id);

  // app: volgende afspraak, adres en werfinfo
  const nx = await svc.next({ user: { email: 'jeffrey@ecofinity.eu' }, now: new Date('2026-12-13T06:00:00Z') });
  assert.equal(nx.current.eventId, `L${loc}`);
  assert.equal((await svc.next({ user: { email: 'niemand@ecofinity.eu' } })).current, null);
  const ag = await svc.agendaDays({ user: { email: 'jeffrey@ecofinity.eu' }, now: new Date('2026-12-13T06:00:00Z') });
  assert.deepEqual(ag.days.map((d) => [d.day, d.items.length]), [['2026-12-13', 1]]);
  assert.equal(ag.days[0].items[0].projectId, 'wp1');
  assert.equal((await svc.agendaDays({ user: { email: 'jeffrey@ecofinity.eu' }, mine: false, now: new Date('2026-12-13T06:00:00Z') })).days.length, 2);
  svc.client = { call: async (m, b) => ({ data: { id: b.id, addresses: [{ type: 'primary', address: { line_1: 'Dorp 1', postal_code: '9660', city: 'Brakel', country: 'BE' } }], telephones: [{ type: 'mobile', number: '0470 11 22 33' }] } }) };
  const pl = await svc.place(`L${loc}`);
  assert.equal(pl.address, 'Dorp 1, 9660 Brakel');
  assert.equal(pl.phones[0].number, '0470 11 22 33');
  assert.equal(pl.projectId, 'wp1');
  await pool.query("INSERT INTO project_delivery_addresses (project_id, line_1, postal_code, city) VALUES ('wp1','Werf 9','9620','Zottegem') ON CONFLICT (project_id) DO NOTHING");
  assert.equal((await svc.place(`L${loc}`)).address, 'Werf 9, 9620 Zottegem');
  await pool.query("DELETE FROM project_delivery_addresses WHERE project_id = 'wp1'");
  svc.client = { call: async () => { throw new Error('plat'); } }; svc._cust.clear();
  assert.match((await svc.place(`L${loc}`)).error, /klantfiche/);
  { // klant kiezen in de Planning: adres, klantfiche en rijtijd vanaf een andere afspraak
    const C = { K1: { first_name: 'An', last_name: 'Buur', web_url: 'https://focus.teamleader.eu/x?id=K1', addresses: [{ type: 'primary', address: { line_1: 'Dorp 2', postal_code: '9660', city: 'Brakel', country: 'BE' } }], telephones: [{ type: 'mobile', number: '+32470112233' }] }, K2: { name: 'Fout', web_url: 'javascript:alert(1)' } };
    const s2 = new WorkOrderService({ pool, client: { call: async (ep, b) => { assert.match(ep, /^(contacts|companies)\.info$/); return { data: { id: b.id, ...C[b.id] } }; } } }); const asked = [];
    s2.routes = { between: async (a, b) => { asked.push([a, b]); return { km: 3.2, min: 6, source: 'x' }; } }; s2.place = async () => ({ address: 'Start 1, 9620 Zottegem' });
    const k = await s2.placeForCustomer({ type: 'contact', id: 'K1', from: 'L5' });
    assert.deepStrictEqual([k.address, k.customer, k.webUrl, k.drive, k.phones.length], ['Dorp 2, 9660 Brakel', 'An Buur', C.K1.web_url, { km: 3.2, min: 6 }, 1]); assert.deepStrictEqual(asked, [['Start 1, 9620 Zottegem', 'Dorp 2, 9660 Brakel']]);
    s2.routes.between = async () => { throw new Error('geen route'); }; assert.equal((await s2.placeForCustomer({ type: 'contact', id: 'K1', from: 'L5' })).drive, null);
    const z = await s2.placeForCustomer({ type: 'company', id: 'K2', from: 'L5' }); assert.deepStrictEqual([z.address, z.webUrl, z.drive], [null, null, undefined]);
    await assert.rejects(s2.placeForCustomer({ type: 'deal', id: 'K1' }), /Ongeldige klant/);
  }

  // pdf en handtekening
  const p = await svc.pdf(s1.id);
  assert.equal(p.buffer.slice(0, 4).toString(), '%PDF');
  assert.match(p.filename, /^WB-\d{4} Familie Peeters\.pdf$/);
  assert.equal((await svc.signature(s1.id)).slice(1, 4).toString(), 'PNG');

  // verwijderen: enkel beheer, enkel Planning
  await assert.rejects(svc.remove(s1.id, { role: 'user' }), /supervisors/);
  await assert.rejects(svc.remove(ivRows[0].id, { role: 'admin' }), /interventie/);
  await svc.remove(s1.id, { role: 'admin' });
  await assert.rejects(svc.get(s1.id), /niet gevonden/);

  await pool.end();
  console.log('WORK ORDER TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
