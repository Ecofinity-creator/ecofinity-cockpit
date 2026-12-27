const assert = require('assert');
const { MailingService, detectCategories, buildAudience, computeProposals, pickEmail, inSendWindow } = require('../src/mailing/mailingService');

// productgroepen uit dealtitels
assert.deepEqual(detectCategories('Zonnepanelen 12 st. + batterij 10 kWh'), ['zonnepanelen', 'thuisbatterij']);
assert.deepEqual(detectCategories('Lucht/water warmtepomp Mitsubishi'), ['lucht-water']);
assert.deepEqual(detectCategories('Warmtepomp geothermie + boring'), ['geothermie']);
assert.deepEqual(detectCategories('Zonneboiler 300 l'), ['zonneboiler']);
assert.deepEqual(detectCategories('Ventilatie systeem D'), ['ventilatie']);
assert.deepEqual(detectCategories('Vervanging CV-ketel'), ['cv-ketel']);
assert.deepEqual(detectCategories('Warmtepompboiler 270 l'), ['warmtepompboiler']);
assert.deepEqual(detectCategories('Airco multisplit 3 binnenunits'), ['lucht-lucht']);
assert.deepEqual(detectCategories('Laadpaal Wallbox Pulsar'), ['laadpunt']);
assert.deepEqual(detectCategories('x', 'Lucht-lucht'), ['lucht-lucht'], 'Type offerte telt mee');
assert.deepEqual(detectCategories('Reinigen zonnepanelen'), [], 'dienstverlening is geen aankoop');
assert.deepEqual(detectCategories('Onderhoud warmtepomp'), []);
assert.deepEqual(detectCategories('Dakwerken'), []);

// doelgroep
assert.equal(pickEmail({ emails: [{ type: 'invoicing', email: 'f@x.be' }, { type: 'primary', email: 'p@x.be' }] }), 'p@x.be');
assert.equal(pickEmail({ emails: [{ type: 'primary', email: 'geen-adres' }] }), null);
const items = [
  { type: 'contact', rec: { id: 'c1', first_name: 'Jan', last_name: 'Peeters', status: 'active', emails: [{ type: 'primary', email: 'jan@x.be' }], marketing_mails_consent: true } },
  { type: 'contact', rec: { id: 'c1', first_name: 'Jan', last_name: 'Peeters', status: 'active', emails: [{ type: 'primary', email: 'jan@x.be' }] } }, // via 2de tag
  { type: 'contact', rec: { id: 'c2', first_name: 'An', last_name: 'B', status: 'active', emails: [{ type: 'primary', email: 'an@x.be' }], marketing_mails_consent: false } },
  { type: 'contact', rec: { id: 'c3', last_name: 'Zonder', status: 'active', emails: [] } },
  { type: 'contact', rec: { id: 'c4', first_name: 'Oud', last_name: 'Klant', status: 'deactivated', emails: [{ type: 'primary', email: 'oud@x.be' }] } },
  { type: 'company', rec: { id: 'b1', name: 'BV Test', status: 'active', emails: [{ type: 'primary', email: 'Info@Test.be' }] } },
  { type: 'contact', rec: { id: 'c5', first_name: 'Weg', last_name: 'Mee', status: 'active', emails: [{ type: 'primary', email: 'weg@x.be' }] } },
  { type: 'contact', rec: { id: 'c7', first_name: 'Tag', last_name: 'Uit', status: 'active', tags: ['Zonnepanelen', 'Unsubscribed'], emails: [{ type: 'primary', email: 'tag@x.be' }] } },
  { type: 'contact', rec: { id: 'c6', first_name: 'Dubbel', last_name: 'Adres', status: 'active', emails: [{ type: 'primary', email: 'jan@x.be' }] } },
];
const a = buildAudience(items, new Set(['weg@x.be']));
assert.deepEqual(a.recipients.map((r) => r.email), ['jan@x.be', 'Info@Test.be']);
assert.equal(a.recipients[0].aanspreking, 'Beste Jan');
assert.equal(a.recipients[1].aanspreking, 'Beste klant');
const why = Object.fromEntries(a.excluded.map((x) => [x.customerId, x.reason]));
assert.match(why.c2, /toestemming/); assert.match(why.c3, /e-mailadres/); assert.match(why.c4, /gedeactiveerd/);
assert.match(why.c5, /uitgeschreven/); assert.match(why.c7, /unsubscribed/i); assert.match(why.c6, /zelfde e-mailadres/);

// tagvoorstellen
const deals = [
  { title: 'Zonnepanelen 8 st.', customer: { type: 'contact', id: 'c1' } },
  { title: 'Thuisbatterij 10 kWh', customer: { type: 'contact', id: 'c1' } },
  { title: 'Reinigen zonnepanelen', customer: { type: 'contact', id: 'c2' } },
  { title: 'Laadpaal', customer: { type: 'company', id: 'b1' } },
  { title: 'Laadpaal', customer: { type: 'contact', id: 'weg' } },
];
const current = new Map([['contact:c1', { name: 'Jan Peeters', tags: ['zonnepanelen'] }], ['contact:c2', { name: 'An B', tags: [] }], ['company:b1', { name: 'BV Test', tags: [] }]]);
const props = computeProposals(deals, current, { zonnepanelen: 'Zonnepanelen', thuisbatterij: 'Thuisbatterij', laadpunt: 'Laadpunt' });
assert.deepEqual(props.map((p) => `${p.customerId}:${p.tag}`), ['b1:Laadpunt', 'c1:Thuisbatterij'], 'bestaande tag (hoofdletterongevoelig) en dienst niet voorgesteld');
assert.equal(computeProposals(deals, current, { laadpunt: '' }).length, 0, 'lege tagnaam = geen voorstel');

// verzendvenster
assert.equal(inSendWindow(new Date('2026-12-21T09:00:00Z')), true, 'maandag 10 u');
assert.equal(inSendWindow(new Date('2026-12-21T19:30:00Z')), false, 'maandag 20u30');
assert.equal(inSendWindow(new Date('2026-12-20T10:00:00Z')), false, 'zondag');

// mail: placeholders + persoonlijke uitschrijflink
const svc = new MailingService({ pool: null, client: null, mailService: null, publicBaseUrl: 'https://cockpit-api.ecofinity.eu/' });
const m = svc._render({ subject: 'Nieuws voor {voornaam}', body: '{aanspreking},\n\nHallo {klant}.' }, { aanspreking: 'Beste Jan', voornaam: 'Jan', name: 'Jan Peeters' }, 'TOKEN123456');
assert.equal(m.subject, 'Nieuws voor Jan');
assert.ok(m.body.startsWith('Beste Jan,\n\nHallo Jan Peeters.'));
assert.ok(m.body.includes('https://cockpit-api.ecofinity.eu/uitschrijven/TOKEN123456'));

// uitschrijven -> cockpit + Teamleader (marketing_mails_consent false)
(async () => {
  const calls = []; const db = { unsub: new Map(), rec: { id: 1, campaign_id: 3, email: 'Jan@X.be', customer_type: 'contact', customer_id: 'c1', token: 'TOKEN123456', unsubscribed_at: null } };
  const pool = { query: async (sql, p = []) => {
    if (/FROM mailing_recipients WHERE token/.test(sql)) return { rows: p[0] === db.rec.token ? [db.rec] : [] };
    if (/UPDATE mailing_recipients SET unsubscribed_at/.test(sql)) { db.rec.unsubscribed_at = new Date(); return { rows: [] }; }
    if (/INSERT INTO mailing_unsubscribes/.test(sql)) { if (!db.unsub.has(p[0])) db.unsub.set(p[0], { email: p[0], customer_type: p[1], customer_id: p[2], tl_done: false }); return { rows: [] }; }
    if (/SELECT \* FROM mailing_unsubscribes WHERE email/.test(sql)) return { rows: db.unsub.has(p[0]) ? [db.unsub.get(p[0])] : [] };
    if (/SET tl_done = TRUE/.test(sql)) { db.unsub.get(p[0]).tl_done = true; return { rows: [] }; }
    throw new Error(`onverwachte query: ${sql}`);
  } };
  const client = { call: async (ep, body) => { calls.push([ep, body]); return { data: {} }; } };
  const s = new MailingService({ pool, client, mailService: null, publicBaseUrl: 'x' });
  const out = await s.unsubscribe('TOKEN123456');
  assert.equal(out.email, 'Jan@X.be');
  assert.ok(db.unsub.has('jan@x.be'), 'adres in kleine letters bewaard');
  assert.deepEqual(calls, [['contacts.update', { id: 'c1', marketing_mails_consent: false }]]);
  assert.equal(db.unsub.get('jan@x.be').tl_done, true);
  await assert.rejects(() => s.unsubscribe('ONBEKEND12345'), /niet \(meer\) geldig/);
  console.log('MAILING OK');
})().catch((e) => { console.error(e); process.exit(1); });

// automatisch taggen bij gewonnen deals
{
  const { autoTagsFor, MailingService: MS } = require('../src/mailing/mailingService');
  const map = { zonnepanelen: 'Zonnepanelen', thuisbatterij: 'Thuisbatterij', 'lucht-water': 'Warmtepomp lucht-water' };
  assert.deepEqual(autoTagsFor('Zonnepanelen + batterij', '', map), { tags: ['Zonnepanelen', 'Thuisbatterij'], doubt: null });
  assert.deepEqual(autoTagsFor('Warmtepomp Daikin', 'Lucht-water', map).tags, ['Warmtepomp lucht-water'], 'Type offerte beslist de soort');
  assert.match(autoTagsFor('Warmtepomp Daikin', '', map).doubt, /zonder soort/);
  assert.deepEqual(autoTagsFor('Reinigen zonnepanelen', '', map), { tags: [], doubt: null });
  assert.deepEqual(autoTagsFor('Zonnepanelen', 'Laadpunt', map), { tags: ['Zonnepanelen'], doubt: null }, 'verkeerd dealveld geeft geen extra tag');
  assert.deepEqual(autoTagsFor('Rainwater station UV', 'Laadpunt', { ...map, waterbehandeling: 'Waterbehandeling' }).tags, ['Waterbehandeling']);
  assert.deepEqual(autoTagsFor('Vloerverwarming', 'Laadpunt', map).tags, []); assert.match(autoTagsFor('Vloerverwarming', 'Laadpunt', map).doubt, /niet overgenomen/);
  assert.deepEqual(autoTagsFor('Laadpaal Easee', 'Laadpunt', { ...map, laadpunt: 'Laadpunt' }).tags, ['Laadpunt']);

  (async () => {
    const db = { settings: { mailing_config: { autoTag: true, autoTagSince: '2026-12-20' } }, log: [] };
    const pool = { query: async (sql, p = []) => {
      if (/FROM settings WHERE key = \$1/.test(sql)) return { rows: db.settings[p[0]] ? [{ value: db.settings[p[0]] }] : [] };
      if (/key = 'quote_funnel_fields'/.test(sql)) return { rows: [{ value: { field: { id: 'F' } } }] };
      if (/FROM deals d WHERE/.test(sql)) return { rows: [{ deal_id: 'd1' }, { deal_id: 'd2' }, { deal_id: 'd3' }].filter((d) => !db.log.some((l) => l[0] === d.deal_id)) };
      if (/INSERT INTO mailing_auto_tagged/.test(sql)) { db.log.push(p); return { rows: [] }; }
      throw new Error(`onverwachte query: ${sql}`);
    } };
    const deals = {
      d1: { status: 'won', title: 'Zonnepanelen 10 st.', lead: { customer: { type: 'contact', id: 'c1' } }, custom_fields: [] },
      d2: { status: 'won', title: 'Warmtepomp', lead: { customer: { type: 'company', id: 'b1' } }, custom_fields: [{ definition: { id: 'F' }, value: 'Lucht-water' }] },
      d3: { status: 'won', title: 'Warmtepomp Mitsubishi', lead: { customer: { type: 'contact', id: 'c2' } }, custom_fields: [] },
    };
    const tagged = [];
    const client = { call: async (ep, b) => {
      if (ep === 'deals.info') return { data: deals[b.id] };
      if (ep === 'contacts.info') return { data: { id: b.id, first_name: 'Jan', last_name: 'P', tags: b.id === 'c1' ? ['zonnepanelen'] : [] } };
      if (ep === 'companies.info') return { data: { id: b.id, name: 'BV X', tags: [] } };
      if (/\.tag$/.test(ep)) { tagged.push([ep, b]); return {}; }
      throw new Error(ep);
    } };
    const s = new MS({ pool, client, mailService: null, publicBaseUrl: 'x' });
    const st = await s.runAutoTag();
    assert.deepEqual(tagged, [['companies.tag', { id: 'b1', tags: ['Warmtepomp lucht-water'] }]], 'enkel wat ontbreekt en duidelijk is');
    assert.deepEqual(db.log.map((l) => [l[0], l[4]]), [['d1', 'nothing'], ['d2', 'tagged'], ['d3', 'doubt']]);
    assert.equal(st.tagged, 1);
    assert.deepEqual(await s.runAutoTag(), { tagged: 0, doubt: 0, nothing: 0, errors: 0 }, 'elke deal maar één keer');
    // meteen bij een nieuwe gewonnen deal (dealsRepo.onWonDeal)
    deals.d4 = { status: 'won', title: 'Laadpaal', lead: { customer: { type: 'contact', id: 'c9' } }, custom_fields: [] };
    s.getConfig = async () => ({ autoTag: true, autoTagSince: '2026-12-20', tagMap: { laadpunt: 'Laadpunt' } });
    const origQ = pool.query;
    pool.query = async (sql, p = []) => (/SELECT 1 FROM mailing_auto_tagged/.test(sql) ? { rows: db.log.some((l) => l[0] === p[0]) ? [{}] : [] } : origQ(sql, p));
    assert.equal(await s.autoTagDeal('d4', '2026-12-20'), 'tagged');
    assert.deepEqual(tagged.at(-1), ['contacts.tag', { id: 'c9', tags: ['Laadpunt'] }]);
    assert.equal(await s.autoTagDeal('d4', '2026-12-20'), null, 'tweede keer niets');
    assert.equal(await s.autoTagDeal('d5', '2025-03-01'), null, 'oude deal uit historische sync: niets');
    // dealsRepo roept de koppeling aan na het bewaren
    const DealsRepo = require('../src/db/repositories/dealsRepo');
    const repo = new DealsRepo({ query: async () => ({ rows: [] }) });
    const seen = []; repo.onWonDeal = async (id, at) => { seen.push([id, at]); };
    await repo.upsertDeal({ dealId: 'd6', customer: 'X', title: 'T', dealClosedAt: '2026-12-21' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, [['d6', '2026-12-21']]);
    console.log('MAILING AUTOTAG OK');
  })().catch((e) => { console.error(e); process.exit(1); });
}
