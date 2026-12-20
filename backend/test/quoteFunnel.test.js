const assert = require('assert');
const { QuoteFunnelService, matchFunnel, keyOf, isDue, inSendHours, resolveTemplate, render, FOOTER } = require('../src/quotes/quoteFunnelService');

const WP = 'cf-wp';
const cf = (v) => [{ definition: { type: 'customFieldDefinition', id: WP }, value: v }];
const opt = (id, label) => ({ id, label, key: keyOf(label) });
const FIELD = { id: WP, options: [opt('o1', 'Lucht-lucht'), opt('o2', 'Lucht-water'), opt('o3', 'Warmtepompboiler'), opt('o4', 'Zonnepanelen'), opt('o5', 'Thuisbatterij'), opt('o6', 'Zonnepanelen + batterij'), opt('o7', 'Laadpaal'), opt('o8', 'Overig')] };
const CFG = { titleFallback: true, off: ['overig'], fieldName: 'Type offerte' };

assert.equal(keyOf('Zonnepanelen + batterij'), 'zonnepanelen-batterij');
assert.equal(keyOf(' Lucht/lucht '), 'lucht-lucht');

// welke reeks: het veld beslist, voor elk type
assert.equal(matchFunnel({ title: 'Lucht/lucht warmtepomp', custom_fields: cf('Lucht-lucht') }, FIELD, CFG).key, 'lucht-lucht');
assert.equal(matchFunnel({ title: 'Warmtepomp', custom_fields: cf('lucht-water') }, FIELD, CFG).key, 'lucht-water');
assert.equal(matchFunnel({ title: 'Zonnepanelen', custom_fields: cf('Warmtepompboiler') }, FIELD, CFG).key, 'warmtepompboiler', 'veld gaat voor op titel');
assert.equal(matchFunnel({ title: 'x', custom_fields: cf('Zonnepanelen') }, FIELD, CFG).key, 'zonnepanelen');
assert.equal(matchFunnel({ title: 'x', custom_fields: cf('Thuisbatterij') }, FIELD, CFG).key, 'thuisbatterij');
assert.equal(matchFunnel({ title: 'x', custom_fields: cf('o6') }, FIELD, CFG).key, 'zonnepanelen-batterij', 'waarde als optie-id');
assert.equal(matchFunnel({ title: 'x', custom_fields: cf('Laadpaal') }, FIELD, CFG).key, 'laadpaal', 'nieuwe waarde = nieuwe reeks');
assert.equal(matchFunnel({ title: 'x', custom_fields: cf('Overig') }, FIELD, CFG).key, null, 'waarde uitgezet');
assert.match(matchFunnel({ title: 'x', custom_fields: cf('Overig') }, FIELD, CFG).reason, /geen mails/);
assert.equal(matchFunnel({ title: 'Reinigen zonnepanelen', custom_fields: cf('Thuisbatterij') }, FIELD, CFG).key, 'reiniging-zonnepanelen', 'reiniging gaat voor op het veld');
assert.equal(matchFunnel({ title: 'Zonnepanelen kuisen', custom_fields: [] }, FIELD, CFG).key, 'reiniging-zonnepanelen');
assert.ok(require('../src/quotes/quoteFunnelTexts')['reiniging-zonnepanelen']['3'].body.includes('reiniging'));
assert.match(matchFunnel({ title: 'Onderhoud warmtepomp', custom_fields: cf('Lucht-water') }, FIELD, CFG).reason, /dienst-offerte/);
assert.equal(matchFunnel({ title: 'Onderhoud', custom_fields: cf('Thuisbatterij') }, FIELD, { ...CFG, skipTitleWords: [] }).key, 'thuisbatterij', 'lijst leeg = uit');
// vangnet op de titel als het veld leeg is
assert.equal(matchFunnel({ title: 'Zonnepanelen 6 kWp + batterij 10 kWh' }, FIELD, CFG).key, 'zonnepanelen-batterij', 'combi = één reeks');
assert.equal(matchFunnel({ title: 'Thuisbatterij Sigenergy' }, FIELD, CFG).key, 'thuisbatterij');
assert.equal(matchFunnel({ title: 'Zonnepanelen 12 st.' }, FIELD, CFG).via, 'titel');
assert.equal(matchFunnel({ title: 'Zonnepanelen 12 st.' }, FIELD, { ...CFG, titleFallback: false }).key, null, 'vangnet uit');
assert.equal(matchFunnel({ title: 'Lucht-lucht warmtepomp', custom_fields: [] }, FIELD, CFG).key, null, 'warmtepomp zonder veld');
assert.match(matchFunnel({ title: 'Lucht-lucht warmtepomp' }, FIELD, CFG).reason, /Type offerte" is niet ingevuld/);
assert.match(matchFunnel({ title: 'Laadpaal' }, null, CFG).reason, /niet gevonden/);

// timing
const cfg = { delays: [0, 4, 10] };
const row = { status: 'active', next_step: 1, enrolled_at: '2026-12-01T08:00:00Z' };
assert.equal(isDue(row, cfg, new Date('2026-12-01T08:05:00Z')), true, 'mail 1 meteen');
assert.equal(isDue({ ...row, next_step: 2 }, cfg, new Date('2026-12-04T08:00:00Z')), false, 'mail 2 nog niet');
assert.equal(isDue({ ...row, next_step: 2 }, cfg, new Date('2026-12-05T08:00:00Z')), true, 'mail 2 na 4 dagen');
assert.equal(isDue({ ...row, next_step: 4 }, cfg, new Date('2027-01-01T08:00:00Z')), false, 'reeks klaar');
assert.equal(isDue({ ...row, status: 'stopped' }, cfg, new Date('2026-12-20T08:00:00Z')), false, 'gestopt');
assert.equal(inSendHours(new Date('2026-12-07T09:30:00Z')), true, 'maandag 10u30');
assert.equal(inSendHours(new Date('2026-12-07T06:00:00Z')), false, 'maandag 7u');
assert.equal(inSendHours(new Date('2026-12-06T10:00:00Z')), false, 'zondag');

// teksten
assert.equal(resolveTemplate({ templates: {} }, 'bat', 2).subject, 'De cijfers achter je offerte');
assert.equal(resolveTemplate({ templates: { 'default:2': { subject: 'A', body: 'a' } } }, 'bat', 2).source, 'algemeen');
assert.equal(resolveTemplate({ templates: { 'default:2': { subject: 'A', body: 'a' }, 'bat:2': { subject: 'B', body: 'b' } } }, 'bat', 2).subject, 'B');
assert.equal(resolveTemplate({ templates: { 'bat:3': { subject: 'B', body: 'b', enabled: false } } }, 'bat', 3).enabled, false);
assert.equal(resolveTemplate({ templates: {} }, 'lucht-water', 2).source, 'standaard reeks', 'MailCamp-tekst per reeks');
assert.match(resolveTemplate({ templates: {} }, 'lucht-water', 2).body, /€1.500 tot €6.000/);
assert.equal(resolveTemplate({ templates: { 'default:1': { subject: 'A', body: 'a' } } }, 'monoblock', 1).source, 'standaard reeks', 'reeks-standaard gaat voor op algemene eigen tekst');
assert.equal(resolveTemplate({ templates: { 'default:1': { subject: 'A', body: 'a' } } }, 'andere-offerte', 1).source, 'algemeen', 'reeks zonder standaard -> algemeen');
for (const k of ['zonnepanelen', 'thuisbatterij', 'geothermie', 'lucht-water', 'lucht-lucht', 'monoblock', 'warmtepompboiler', 'laadpunt']) {
  for (const st of [1, 2, 3]) {
    const t = resolveTemplate({ templates: {} }, k, st);
    assert.ok(t.body.startsWith('{aanspreking},'), `${k} ${st} begint met aanspreking`);
    assert.ok(!/%%|Lucht-water warmtepomp — Mail|<[a-z]/i.test(t.body), `${k} ${st} geen MailCamp-resten`);
  }
}
assert.equal(render('{aanspreking} {offerte} {x}', { aanspreking: 'Beste Jan', offerte: 'Batterij' }), 'Beste Jan Batterij {x}');

// ronde met nep-database en nep-Teamleader
function setup({ deals, statuses = {}, rows = [] }) {
  const db = { funnel: new Map(rows.map((r) => [r.deal_id, { attempts: 0, next_step: 1, created_at: new Date().toISOString(), checked_at: new Date().toISOString(), ...r }])), mails: [], log: [] };
  const pool = { query: async (sql, p = []) => {
    if (/FROM settings WHERE key/.test(sql)) return { rows: p[0] === 'quote_funnel' ? [{ value: { enabled: true, delays: [0, 4, 10], templates: {}, fieldName: 'Type warmtepomp' } }] : [] };
    if (/INSERT INTO settings/.test(sql)) return { rows: [] };
    if (/^SELECT \* FROM quote_funnel$/.test(sql.trim())) return { rows: [...db.funnel.values()] };
    if (/SELECT (\*|deal_id, to_email) FROM quote_funnel WHERE status = 'active'/.test(sql)) return { rows: [...db.funnel.values()].filter((r) => r.status === 'active') };
    if (/INSERT INTO quote_funnel \(deal_id, status, deal_title, stop_reason\) VALUES \(\$1,'baseline'/.test(sql)) { db.funnel.set(p[0], { deal_id: p[0], status: 'baseline' }); return { rows: [{ deal_id: p[0] }] }; }
    if (/INSERT INTO quote_funnel \(deal_id, status, deal_title, stop_reason, checked_at\)/.test(sql)) { db.funnel.set(p[0], { deal_id: p[0], status: 'nomatch', stop_reason: p[2], created_at: new Date().toISOString(), checked_at: new Date().toISOString() }); return { rows: [] }; }
    if (/INSERT INTO quote_funnel \(deal_id, funnel_key, status/.test(sql)) { db.funnel.set(p[0], { deal_id: p[0], funnel_key: p[1], status: 'active', to_email: p[4], enrolled_at: p[5], next_step: 1, attempts: 0 }); return { rows: [] }; }
    if (/UPDATE quote_funnel SET status = 'stopped'/.test(sql)) { const r = db.funnel.get(p[0]); if (r && r.status === 'active') { Object.assign(r, { status: 'stopped', stop_reason: p[1] }); return { rows: [{ deal_id: p[0] }] }; } return { rows: [] }; }
    if (/UPDATE quote_funnel SET next_step/.test(sql)) { const r = db.funnel.get(p[0]); r.next_step = p[1]; if (p[1] > 3) r.status = 'done'; return { rows: [] }; }
    if (/UPDATE quote_funnel SET to_email/.test(sql)) return { rows: [] };
    if (/UPDATE quote_funnel SET attempts/.test(sql)) { const r = db.funnel.get(p[0]); r.attempts = p[1]; if (p[1] >= 3) r.status = 'failed'; return { rows: [] }; }
    if (/INSERT INTO quote_funnel_mails/.test(sql)) { db.mails.push({ deal_id: p[0], step: p[2], to: p[3], subject: p[4], status: p[5] }); return { rows: [] }; }
    if (/COUNT\(\*\)::int AS n FROM quote_funnel_mails WHERE status = 'failed'/.test(sql)) return { rows: [{ n: db.mails.filter((m) => m.status === 'failed').length }] };
    if (/COUNT\(\*\)::int AS n FROM quote_funnel WHERE status = 'failed'/.test(sql)) return { rows: [{ n: [...db.funnel.values()].filter((r) => r.status === 'failed').length }] };
    if (/FROM quote_followup_log/.test(sql)) return { rows: db.log.filter((l) => l === p[0]).map(() => ({ 1: 1 })) };
    return { rows: [] };
  } };
  const quoteService = {
    _getOpenDeals: async () => ({ deals: deals.filter((d) => (statuses[d.id] || 'open') === 'open'), included: [] }),
    _getLookups: async () => ({ phases: new Map([['ph-sent', 'Offerte verzonden'], ['ph-new', 'Nieuw']]) }),
  };
  const client = {
    call: async (ep, { id }) => {
      if (ep === 'deals.info') { const d = deals.find((x) => x.id === id); return { data: { ...d, status: statuses[id] || 'open' } }; }
      return { data: {} };
    },
    listAll: async () => [{ id: WP, context: 'deal', label: 'Type warmtepomp', type: 'single_select', configuration: { options: [{ id: 'o2', value: 'Lucht-water' }, { id: 'o5', value: 'Thuisbatterij' }] } }],
  };
  const sent = [];
  const mailService = {
    configured: true,
    mailer: { from: 'info@ecofinity.eu', send: async (m) => { sent.push(m); }, _getToken: async () => 'tok' },
    getSettings: async () => ({ bcc: 'tl@track.teamleader.eu', copyBcc: '' }),
    _compose: async (b) => ({ html: b, attachments: [] }),
    _recipient: async (id) => ({ deal: { ...deals.find((x) => x.id === id), status: statuses[id] || 'open' }, emails: ['jan@klant.be'], aanspreking: 'Beste Jan', voornaam: 'Jan', klant: 'Jan Peeters' }),
  };
  const svc = new QuoteFunnelService({ pool, client, quoteService, mailService });
  return { svc, db, sent, statuses };
}

(async () => {
  const monday = new Date('2026-12-07T09:30:00Z');
  const deals = [
    { id: 'd1', title: 'Thuisbatterij 10 kWh', current_phase: { id: 'ph-sent' } },
    { id: 'd2', title: 'Lucht-water warmtepomp', current_phase: { id: 'ph-sent' }, custom_fields: cf('Lucht-water') },
    { id: 'd3', title: 'Zonnepanelen', current_phase: { id: 'ph-new' } },
    { id: 'd4', title: 'Lucht-lucht airco', current_phase: { id: 'ph-sent' } },
  ];

  // eerste ronde: bestaande offertes enkel noteren, niets sturen
  let t = setup({ deals });
  let st = await t.svc.runDue({ now: monday });
  assert.equal(st.baseline, 3);
  assert.equal(t.sent.length, 0, 'bij het aanzetten krijgt niemand mail');

  // nieuwe offerte na het aanzetten -> ingeschreven + mail 1
  t = setup({ deals, rows: [{ deal_id: 'x', status: 'baseline' }] });
  st = await t.svc.runDue({ now: monday });
  assert.equal(st.enrolled, 2, 'batterij + lucht-water');
  assert.equal(st.nomatch, 1, 'airco zonder dealveld');
  assert.equal(t.db.funnel.get('d4').status, 'nomatch');
  assert.equal(t.db.funnel.get('d2').funnel_key, 'lucht-water');
  assert.equal(t.db.funnel.get('d1').funnel_key, 'thuisbatterij', 'batterij via titel (veld leeg)');
  assert.equal(t.sent.length, 2, 'mail 1 meteen');
  assert.equal(t.sent[0].subject, 'Je offerte goed ontvangen?');
  assert.deepEqual(t.sent[0].bcc, ['tl@track.teamleader.eu'], 'kopie naar Teamleader (bij de deal)');
  assert.ok(t.sent[0].html.includes(FOOTER), 'afmeldzin onderaan');
  assert.ok(t.sent[0].html.includes('Beste Jan'));
  assert.equal(t.db.funnel.get('d1').next_step, 2);
  assert.equal(t.db.funnel.get('d3'), undefined, 'andere fase: niet ingeschreven');

  // mail 2 pas na 4 dagen; zondag niets
  st = await t.svc.runDue({ now: new Date('2026-12-09T09:30:00Z') });
  assert.equal(t.sent.length, 2, 'nog geen mail 2');
  st = await t.svc.runDue({ now: new Date('2026-12-13T09:30:00Z') });
  assert.equal(t.sent.length, 2, 'zondag niet');

  // klant bestelt -> reeks stopt, geen mail 2
  t.statuses.d1 = 'won';
  st = await t.svc.runDue({ now: new Date('2026-12-14T09:30:00Z') });
  assert.equal(t.db.funnel.get('d1').status, 'stopped');
  assert.match(t.db.funnel.get('d1').stop_reason, /besteld/);
  assert.equal(t.sent.filter((m) => m.subject === 'De cijfers achter je offerte').length, 1, 'enkel d2 krijgt mail 2');

  // klant antwoordt -> stoppen
  const n = await t.svc.stopForReply('JAN@klant.be');
  assert.equal(n, 1);
  assert.equal(t.db.funnel.get('d2').status, 'stopped');

  // vlak voor het versturen gewonnen (lijst nog niet ververst): toch geen mail
  t = setup({ deals: [deals[0]], rows: [{ deal_id: 'd1', funnel_key: 'thuisbatterij', status: 'active', next_step: 3, enrolled_at: '2026-11-20T08:00:00Z', to_email: 'jan@klant.be' }] });
  t.svc.quoteService._getOpenDeals = async () => ({ deals: [deals[0]], included: [] }); // lijst zegt nog 'open'
  t.statuses.d1 = 'won';
  await t.svc.runDue({ now: monday });
  assert.equal(t.sent.length, 0, 'gewonnen deal krijgt geen "Nog iets te verduidelijken?"');
  assert.equal(t.db.funnel.get('d1').status, 'stopped');

  // mail 3 -> reeks klaar
  t = setup({ deals: [deals[0]], rows: [{ deal_id: 'd1', funnel_key: 'thuisbatterij', status: 'active', next_step: 3, enrolled_at: '2026-11-20T08:00:00Z', to_email: 'jan@klant.be' }] });
  await t.svc.runDue({ now: monday });
  assert.equal(t.sent[0].subject, 'Nog iets te verduidelijken?');
  assert.equal(t.db.funnel.get('d1').status, 'done');

  // handmatig stoppen
  t = setup({ deals: [deals[0]], rows: [{ deal_id: 'd1', funnel_key: 'thuisbatterij', status: 'active', next_step: 2, enrolled_at: '2026-12-06T08:00:00Z' }] });
  await t.svc.stopManually('d1', 'Steven');
  assert.equal(t.db.funnel.get('d1').status, 'stopped');
  await assert.rejects(() => t.svc.stopManually('d1', 'Steven'), /Er loopt geen mailreeks/);

  // gezondheidscontrole
  t = setup({ deals: [deals[0]], rows: [{ deal_id: 'x', status: 'baseline' }] });
  await t.svc.runDue({ now: monday });
  let h = await t.svc.health({ now: new Date(monday.getTime() + 5 * 60000) });
  assert.equal(h.ok, true, JSON.stringify(h.problems));
  h = await t.svc.health({ now: new Date(monday.getTime() + 90 * 60000) });
  assert.equal(h.ok, false);
  assert.match(h.problems.join(), /laatste geslaagde ronde/);
  t.svc.mailService.mailer._getToken = async () => { throw new Error('invalid_client'); };
  h = await t.svc.health({ now: new Date(monday.getTime() + 60000) });
  assert.match(h.problems.join(), /Microsoft 365 weigert/);
  // mail die vastzit (> 1 dag over tijd)
  t = setup({ deals: [deals[0]], rows: [{ deal_id: 'd1', funnel_key: 'thuisbatterij', status: 'active', next_step: 2, enrolled_at: '2026-11-01T08:00:00Z' }] });
  t.svc.lastOkAt = new Date();
  h = await t.svc.health();
  assert.match(h.problems.join(), /over tijd/);

  console.log('quoteFunnel.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });

// verzenduren: weekend en nacht tellen niet mee voor "over tijd"
{
  const { sendHoursBetween } = require('../src/quotes/quoteFunnelService');
  const sat1930 = Date.parse('2026-12-12T18:30:00Z'); // za 19:30 Brussel
  const mon0656 = Date.parse('2026-12-14T05:56:00Z'); // ma 06:56
  const mon1200 = Date.parse('2026-12-14T11:00:00Z'); // ma 12:00
  const tue1200 = Date.parse('2026-12-15T11:00:00Z'); // di 12:00
  if (sendHoursBetween(sat1930, mon0656) !== 0) throw new Error('weekend telt mee');
  if (sendHoursBetween(sat1930, mon1200) !== 4) throw new Error('ma 8-12 = 4 u');
  if (!(sendHoursBetween(sat1930, tue1200) > 11)) throw new Error('dinsdag middag is te laat');
  console.log('verzenduren: ok');
}
