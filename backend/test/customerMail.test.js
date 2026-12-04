const assert = require('assert');
const T = require('../src/mail/mailTemplates');
const CustomerMailService = require('../src/mail/customerMailService');
const GraphMailer = require('../src/mail/graphMailer');

// --- teksten kiezen ---
let t = T.resolveTemplate([], '07', ['pv']);
assert.equal(t.source, 'standaard'); assert.match(t.body, /\{reviewlink\}/);
assert.equal(T.resolveTemplate([], '04', []), null, 'geen mail bij "in te plannen"');
const rows = [
  { phase_code: '05', type_key: '', enabled: true, subject: 'B', body: 'basis' },
  { phase_code: '05', type_key: 'wp', enabled: true, subject: 'W', body: 'wp' },
  { phase_code: '05', type_key: 'wplw', enabled: true, subject: 'LW', body: 'lw' },
];
assert.equal(T.resolveTemplate(rows, '05', ['wp', 'wplw']).subject, 'LW', 'specifiek type gaat voor');
assert.equal(T.resolveTemplate(rows, '05', ['wp']).subject, 'W');
assert.equal(T.resolveTemplate(rows, '05', ['pv']).subject, 'B', 'geen eigen versie -> basismail');
assert.equal(T.resolveTemplate([{ phase_code: '06', type_key: '', enabled: false, subject: 'x', body: 'y' }], '06', []).enabled, false);

// --- invullen ---
assert.equal(T.render('{aanspreking}, {leverdatum} {onbekend}', { aanspreking: 'Beste Steven', leverdatum: null }), 'Beste Steven, [leverdatum invullen] {onbekend}');
assert.deepEqual(T.missingFields('a [leverdatum invullen] b [reviewlink invullen]'), ['leverdatum', 'reviewlink']);
assert.equal(T.fmtDate('2026-12-04'), '4 december 2026');
assert.deepEqual(T.salutationFor({ first_name: 'Emily', last_name: 'Motte' }), { aanspreking: 'Beste Emily', klant: 'Emily Motte', voornaam: 'Emily' });
assert.equal(T.salutationFor({ name: 'Bouw NV' }).aanspreking, 'Beste klant');
assert.match(T.toHtml('a <b>\nhttps://g.page/r/x'), /&lt;b&gt;<br><a href="https:\/\/g.page\/r\/x">/);

(async () => {
  // --- service ---
  const db = { settings: { reviewUrl: 'https://g.page/r/ecofinity/review', bcc: 'tl@track.teamleader.eu', copyBcc: 'info@ecofinity.eu, TL@track.teamleader.eu' }, tpl: [], mails: [] };
  const pool = { query: async (sql, p = []) => {
    if (/FROM settings/.test(sql)) return { rows: [{ value: db.settings }] };
    if (/FROM mail_templates/.test(sql)) return { rows: db.tpl };
    if (/FROM project_installations/.test(sql)) return { rows: [] };
    if (/SELECT sent_at/.test(sql)) return { rows: db.mails.filter((m) => m.status === 'sent' && m.phase === p[1]).map((m) => ({ sent_at: 'x', to_email: m.to })) };
    if (/INSERT INTO customer_mails/.test(sql)) { db.mails.push({ phase: p[2], to: p[3], status: p[6], error: p[7] }); return { rows: [] }; }
    return { rows: [] };
  } };
  const client = { call: async (ep, b) => {
    if (ep === 'deals.info') return { data: { id: 'd1', title: 'Deal', lead: { customer: { type: 'contact', id: 'c1' } } } };
    if (ep === 'contacts.info') return { data: { id: b.id, first_name: 'Steven', last_name: 'de Guchteneire', emails: [{ type: 'primary', email: 'steven@example.be' }] } };
    return { data: null };
  } };
  const projectsRepo = { getProjectRow: async () => ({ project_id: 'p1', deal_id: 'd1', project_title: 'Lucht-water warmtepomp', delivery_date: '2026-12-04' }) };
  const sentMails = []; let fail = false;
  const mailer = { configured: true, from: 'info@ecofinity.eu', send: async (m) => { if (fail) throw new Error('weigering'); sentMails.push(m); } };
  const svc = new CustomerMailService({ pool, client, projectsRepo, mailer });

  let pv = await svc.preview('p1', '03', ['wplw']);
  assert.deepEqual(pv.to, ['steven@example.be']);
  assert.match(pv.body, /^Beste Steven,/); assert.match(pv.body, /Lucht-water warmtepomp/); assert.deepEqual(pv.missing, []);
  db.tpl = [{ phase_code: '03', type_key: '', enabled: true, subject: 'S', body: 'Levering {leverdatum}' }];
  assert.equal((await svc.preview('p1', '03', [])).body, 'Levering 4 december 2026', 'leverdatum uit de Kanban');
  db.tpl = [];
  pv = await svc.preview('p1', '05', []);
  assert.deepEqual(pv.missing, ['uitvoeringsdatum'], 'geen planning -> te vervolledigen');
  pv = await svc.preview('p1', '07', []);
  assert.match(pv.body, /https:\/\/g\.page\/r\/ecofinity\/review/);
  assert.equal((await svc.preview('p1', '04', [])).applicable, false);

  await assert.rejects(svc.send('p1', { phaseCode: '05', to: ['steven@example.be'], subject: 'x', body: 'op [uitvoeringsdatum invullen]' }), /Vul eerst in/);
  await assert.rejects(svc.send('p1', { phaseCode: '05', to: ['geen-adres'], subject: 'x', body: 'y' }), /Ongeldig/);
  const r = await svc.send('p1', { phaseCode: '07', to: ['steven@example.be'], subject: 'Klaar', body: 'Tekst', author: 'Steven' });
  assert.equal(r.sent, true);
  assert.deepEqual(sentMails[0].bcc, ['tl@track.teamleader.eu', 'info@ecofinity.eu'], 'kopie naar Teamleader + extra kopie, zonder dubbels');
  assert.equal(db.mails.at(-1).status, 'sent');
  assert.ok((await svc.preview('p1', '07', [])).alreadySent, 'al verstuurd wordt gemeld');
  fail = true;
  await assert.rejects(svc.send('p1', { phaseCode: '06', to: ['steven@example.be'], subject: 'x', body: 'y' }));
  assert.equal(db.mails.at(-1).status, 'failed', 'mislukte mail gelogd');

  await assert.rejects(svc.saveSettings({ reviewUrl: 'http://onveilig' }), /https/);

  // --- Graph-mailer ---
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push([url, opts]);
    if (url.includes('login.microsoftonline.com')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    return { ok: true, status: 202, json: async () => ({}) };
  };
  const gm = new GraphMailer({ tenantId: 't', clientId: 'c', clientSecret: 's', from: 'info@ecofinity.eu', fetchImpl });
  await gm.send({ to: ['a@b.be'], bcc: ['x@y.be'], subject: 'S', html: '<p>h</p>' });
  assert.match(calls[1][0], /users\/info%40ecofinity\.eu\/sendMail$/);
  const payload = JSON.parse(calls[1][1].body);
  assert.equal(payload.saveToSentItems, true); assert.equal(payload.message.bccRecipients[0].emailAddress.address, 'x@y.be');
  assert.equal(new GraphMailer({}).configured, false);
  await assert.rejects(new GraphMailer({}).send({ to: ['a@b.be'], subject: 's', html: 'h' }), /nog niet ingesteld/);

  console.log('CUSTOMER MAIL TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// testmail
(async () => {
  const CustomerMailService2 = require('../src/mail/customerMailService');
  const sent = [];
  const svc = new CustomerMailService2({ pool: { query: async () => ({ rows: [{ value: { bcc: '' } }] }) }, client: {}, projectsRepo: {},
    mailer: { configured: true, from: 'info@ecofinity.eu', send: async (m) => sent.push(m) } });
  const r = await svc.sendTest('steven@ecofinity.eu', 'Steven');
  assert.equal(r.sent, true); assert.deepEqual(sent[0].to, ['steven@ecofinity.eu']); assert.match(sent[0].html, /testmail/i);
  await assert.rejects(svc.sendTest('geen-adres'), /Ongeldig/);
  console.log('TESTMAIL OK');
})().catch((e) => { console.error(e); process.exit(1); });

// handtekening
(() => {
  const Sig = require('../src/mail/mailSignature');
  const T3 = require('../src/mail/mailTemplates');
  const h = Sig.signatureHtml(Sig.normalizeSignature({}));
  assert.match(h, /cid:ecofinity-logo/); assert.match(h, /Het Ecofinity-team/); assert.match(h, /mailto:info@ecofinity.eu/);
  assert.doesNotMatch(h, /479/);
  const empty = Sig.signatureHtml(Sig.normalizeSignature({ services: '', phone: '' }));
  assert.doesNotMatch(empty, /Laadinfrastructuur/); assert.doesNotMatch(empty, />T</);
  assert.ok(Sig.logoAttachment().contentBytes.length > 1000);
  const legacy = 'Beste Jan,\n\nTekst.\n\nMet vriendelijke groeten,\nHet Ecofinity-team\nEcofinity BV · Energy & Building Solutions\ninfo@ecofinity.eu · 055 49 58 65';
  assert.equal(T3.stripSignature(legacy), 'Beste Jan,\n\nTekst.');
  assert.equal(T3.stripSignature('Beste Jan,\n\nMet vriendelijke groeten,\nJan'), 'Beste Jan,\n\nMet vriendelijke groeten,\nJan');
  assert.doesNotMatch(T3.DEFAULT_TEMPLATES['07'].body, /Met vriendelijke groeten/);
  console.log('SIGNATURE OK');
})();

// Leverdatum-mails (Kanban): standaardtekst met (vorige) leverdatum
{
  const T2 = require('../src/mail/mailTemplates');
  const assert5 = require('assert');
  const lev = T2.resolveTemplate([], 'lev', []);
  const levw = T2.resolveTemplate([], 'levw', []);
  assert5.ok(lev && levw && lev.enabled && levw.enabled);
  const body = T2.render(levw.body, { aanspreking: 'Beste Jan', projecttype: 'Airco', leverdatum: '15 januari 2027', vorigeleverdatum: '7 januari 2027' });
  assert5.ok(/15 januari 2027/.test(body) && /7 januari 2027/.test(body) && !T2.missingFields(body).length);
  console.log('DELIVERY MAIL OK');
}
