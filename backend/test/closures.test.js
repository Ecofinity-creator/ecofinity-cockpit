const assert = require('assert');
const { ClosureService, noticeFor, powershell, validate } = require('../src/planning/closureService');
const { periodsWith, currentPeriod, replyHtml, OutOfOfficeService } = require('../src/planning/outOfOfficeService');
const Sig = require('../src/mail/mailSignature');

const kerst = validate({ from: '2026-12-21', to: '2027-01-01' });
assert.ok(kerst.notice.includes('{van}') && kerst.reply.includes('{tot}'));
assert.throws(() => validate({ from: '2026-12-21', to: '2026-12-01' }), /einddatum/);
assert.throws(() => validate({ from: '2026-12-28', to: '2027-01-02' }, [kerst]), /Overlapt/);

// melding 14 dagen vooraf t/m laatste sluitingsdag
assert.strictEqual(noticeFor([kerst], new Date('2026-12-06T12:00:00Z')), null);
assert.strictEqual(noticeFor([kerst], new Date('2026-12-07T12:00:00Z')).id, kerst.id);
assert.strictEqual(noticeFor([kerst], new Date('2027-01-01T20:00:00Z')).id, kerst.id);
assert.strictEqual(noticeFor([kerst], new Date('2027-01-02T12:00:00Z')), null);

// PowerShell: datums, prepend, uitzondering cockpitmails en herhaling in een draad
const ps = powershell(kerst).script;
assert.ok(ps.includes("[datetime]'2026-12-07T00:00:00'") && ps.includes("[datetime]'2027-01-02T00:00:00'"));
assert.ok(ps.includes('-ApplyHtmlDisclaimerLocation Prepend') && ps.includes('-SentToScope NotInOrganization'));
assert.ok(ps.includes("X-Ecofinity-Cockpit") && ps.includes('Ecofinity is gesloten van'));
assert.ok(ps.includes('21/12/2026') && ps.includes('01/01/2027') && ps.includes('maandag 04/01/2027'));

// autoreply: sluitingsdagen uit persoonlijk verlof, sluiting eigen periode
const blocks = [{ date: '2026-12-17', endDate: '2026-12-23', start: '00:00', end: '23:59', status: 'approved' }];
const ps2 = periodsWith(blocks, [kerst]);
assert.deepStrictEqual(ps2.map((p) => [p.type, p.from, p.to]), [['leave', '2026-12-17', '2026-12-18'], ['closure', '2026-12-21', '2027-01-01']]);
assert.strictEqual(currentPeriod(ps2, new Date('2026-12-15T10:00:00Z')).type, 'leave');
assert.strictEqual(currentPeriod(ps2, new Date('2026-12-20T10:00:00Z')).endMs, Date.parse('2026-12-20T23:00:00Z')); // verlof stopt waar de sluiting begint
const cp = currentPeriod(ps2, new Date('2026-12-21T08:00:00Z'));
assert.strictEqual(cp.type, 'closure');
assert.ok(cp.key.startsWith('S|'));
const html = replyHtml({ text: kerst.reply, person: 'Arne', period: cp, signature: null, logoUrl: 'https://x/l.png' });
assert.ok(html.includes('21/12/2026') && html.includes('01/01/2027') && html.includes('maandag 04/01/2027'));

// handtekening van cockpitmails krijgt de melding, de autoreply niet
(async () => {
  const store = new Map();
  const pool = { query: async (sql, params) => {
    if (/^SELECT value FROM settings/.test(sql)) return { rows: store.has(params[0]) ? [{ value: store.get(params[0]) }] : [] };
    if (/^INSERT INTO settings/.test(sql)) { store.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    return { rows: [] };
  } };
  const svc = new ClosureService({ pool });
  const { closure } = await svc.upsert({ from: '2026-12-21', to: '2027-01-01' });
  await svc.refreshNotice(new Date('2026-12-10T10:00:00Z'));
  assert.ok(Sig.signatureHtml(null).includes('Ecofinity is gesloten van 21/12/2026'));
  assert.ok(!Sig.signatureHtml(null, 'x', { notice: false }).includes('gesloten'));
  assert.ok(!replyHtml({ text: 'x', person: 'A', period: { to: '2026-12-11', back: '2026-12-14' }, signature: null, logoUrl: 'x' }).includes('gesloten'));
  await svc.refreshNotice(new Date('2027-01-05T10:00:00Z'));
  assert.ok(!Sig.signatureHtml(null).includes('gesloten'));
  // datum wijzigen -> mailregel opnieuw nodig
  await svc.upsert({ ...closure, ruleDone: true });
  const r = await svc.upsert({ id: closure.id, from: '2026-12-22', to: '2027-01-01' });
  assert.strictEqual(r.closure.ruleDone, false);
  // volledige afwezigheidsronde tijdens de sluiting: iedereen krijgt de sluitingstekst
  const box = { 'a@x.be': { status: 'disabled' }, 'b@x.be': { status: 'disabled' } };
  const graph = { configured: true, request: async (method, path, body) => {
    const mail = decodeURIComponent(path.split('/')[2]);
    if (method === 'GET') return box[mail];
    box[mail] = { ...box[mail], ...body.automaticRepliesSetting }; return null;
  } };
  const agenda = { lookups: async () => ({ users: [{ id: 'u1', name: 'A', email: 'a@x.be' }, { id: 'u2', name: 'B', email: 'b@x.be' }] }), _tlLeaves: async () => [] };
  const ooo = new OutOfOfficeService({ pool, graph, agenda, mailService: { getSettings: async () => ({ signature: null }) }, publicBaseUrl: 'https://b', closures: svc });
  await ooo.run({ now: new Date('2026-12-23T10:00:00Z') });
  for (const m of ['a@x.be', 'b@x.be']) {
    assert.strictEqual(box[m].status, 'scheduled');
    assert.ok(box[m].externalReplyMessage.includes('Ecofinity is gesloten van 22/12/2026'));
  }
  // sluiting verwijderd -> melding uit
  await svc.remove(closure.id); ooo._running = false;
  await ooo.run({ now: new Date('2026-12-23T10:00:00Z') });
  assert.strictEqual(box['a@x.be'].status, 'disabled');
  Sig.setNotice(null);
  console.log('closures OK');
})().catch((e) => { console.error(e); process.exit(1); });
(async () => {
  const store = new Map();
  const pool = { query: async (sql, params) => {
    if (/^SELECT value FROM settings/.test(sql)) return { rows: store.has(params[0]) ? [{ value: store.get(params[0]) }] : [] };
    if (/^INSERT INTO settings/.test(sql)) { store.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    return { rows: [] };
  } };
  const svc = new ClosureService({ pool });
  const { closure } = await svc.upsert({ from: '2027-07-19', to: '2027-08-06', ruleDone: true });
  const r = await svc.upsert({ id: closure.id, from: '2027-07-19', to: '2027-08-06', label: 'Bouwverlof' });
  assert.strictEqual(r.closure.ruleDone, true); // enkel omschrijving gewijzigd -> blijft uitgevoerd
  Sig.setNotice(null);
  console.log('closures label OK');
})();
