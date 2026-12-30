const assert = require('assert');
const T = require('../src/mail/mailTemplates');
const { AppointmentNotices, mobileOf, brusselsNow, previousText } = require('../src/planning/appointmentNotices');

// gsm-nummer: mobiel type eerst, anders een Belgisch 04-nummer, vaste lijn nooit
assert.strictEqual(mobileOf({ telephones: [{ type: 'phone', number: '09 123 45 67' }, { type: 'mobile', number: '0475 12 34 56' }] }), '32475123456');
assert.strictEqual(mobileOf({ telephones: [{ type: 'phone', number: '0476/11.22.33' }] }), '32476112233');
assert.strictEqual(mobileOf({ telephones: [{ type: 'phone', number: '055 42 11 11' }] }), null);
assert.strictEqual(brusselsNow(new Date('2026-12-15T17:30:00Z')).hour, 18);
assert.strictEqual(brusselsNow(new Date('2026-07-15T17:30:00Z')).hour, 19);

// template bestaat en kent zijn invulvelden
assert.ok(T.MAIL_PHASES.some((p) => p.code === 'afs'));
assert.ok(T.DEFAULT_TEMPLATES.afs.body.includes('{afspraakdatum}'));

// in-memory "pool"
function fakePool() {
  const rows = new Map(); const mails = []; const settings = {};
  return {
    rows, mails, settings,
    async query(sql, p = []) {
      if (/^SELECT value FROM settings/.test(sql)) return { rows: settings[p[0]] ? [{ value: settings[p[0]] }] : [] };
      if (/^INSERT INTO settings/.test(sql)) { settings[p[0]] = JSON.parse(p[1]); return { rows: [] }; }
      if (/^SELECT date, start_time, end_time, wa_status FROM appointment_notices/.test(sql)) { const r = rows.get(p[0]); return { rows: r ? [r] : [] }; }
      if (/^INSERT INTO appointment_notices/.test(sql)) {
        const old = rows.get(p[0]) || {};
        const moved = p[9];
        rows.set(p[0], { ...old, event_id: p[0], customer: p[1] ? JSON.parse(p[1]) : null, deal_id: p[2], title: p[3], date: p[4], start_time: p[5], end_time: p[6], wa_wanted: p[7], wa_status: moved ? null : (old.wa_status || null) });
        return { rows: [] };
      }
      if (/^UPDATE appointment_notices SET who_names/.test(sql)) { Object.assign(rows.get(p[0]), { who_names: p[1], end_date: p[2] }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET invite_at = now\(\)/.test(sql)) { Object.assign(rows.get(p[0]), { invite_at: new Date(), confirmed_at: null, confirmed_by: null }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET confirmed_at = COALESCE/.test(sql)) { const r = rows.get(p[0]); if (r.invite_at && !r.confirmed_at) Object.assign(r, { confirmed_at: new Date(), confirmed_by: p[1] }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET confirmed_at = now\(\)/.test(sql)) { Object.assign(rows.get(p[0]), { confirmed_at: new Date(), confirmed_by: p[1] }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET confirmed_at = NULL/.test(sql)) { Object.assign(rows.get(p[0]), { confirmed_at: null, confirmed_by: null }); return { rows: [] }; }
      if (/^SELECT \* FROM appointment_notices WHERE event_id/.test(sql)) { const r = rows.get(p[0]); return { rows: r ? [r] : [] }; }
      if (/^UPDATE appointment_notices SET mail_to/.test(sql)) { Object.assign(rows.get(p[0]), { mail_to: p[1] }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET mail_error/.test(sql)) return { rows: [] };
      if (/^INSERT INTO customer_mails/.test(sql)) { mails.push({ to: p[2], subject: p[3], body: p[4], status: p[5], code: p[8] }); return { rows: [] }; }
      if (/^SELECT \* FROM appointment_notices WHERE wa_wanted/.test(sql)) return { rows: [...rows.values()].filter((r) => r.wa_wanted && !r.wa_status && r.date === p[0] && (!r.invite_at || r.confirmed_at)) };
      if (/^UPDATE appointment_notices SET wa_status = \$2/.test(sql)) { Object.assign(rows.get(p[0]), { wa_status: p[1], wa_error: p[2], wa_to: p[3] }); return { rows: [] }; }
      if (/^UPDATE appointment_notices SET wa_status = 'skipped'/.test(sql)) { const r = rows.get(p[0]); if (r && !r.wa_status) r.wa_status = 'skipped'; return { rows: [] }; }
      if (/^UPDATE appointment_notices SET agreed_for/.test(sql)) { Object.assign(rows.get(p[0]), { agreed_for: p[1], agreed_at: p[1] ? new Date() : null }); return { rows: [] }; }
      if (/^SELECT event_id, agreed_for/.test(sql)) return { rows: [...rows.values()].filter((r) => p[0].includes(r.event_id) && r.agreed_for) };
      throw new Error(`onverwachte query: ${sql}`);
    },
  };
}

(async () => {
  const pool = fakePool();
  const sentMails = []; const sentWa = [];
  const client = { async call(ep, { id }) {
    if (ep === 'contacts.info' && id === 'c1') return { data: { first_name: 'Jan', last_name: 'Peeters', gender: 'male', emails: [{ email: 'jan@peeters.be' }], telephones: [{ type: 'mobile', number: '0475 12 34 56' }] } };
    if (ep === 'events.info') return { data: { starts_at: '2026-12-16T07:00:00+00:00' } };
    throw new Error(`${ep} ${id}`);
  } };
  const mailService = {
    configured: true,
    mailer: { async send(m) { sentMails.push(m); } },
    async listTemplates() { return []; },
    async getSettings() { return { bcc: 'x@track.teamleader.eu', copyBcc: '' }; },
    async _compose(body) { return { html: body }; },
    constructor: { bccList: (s) => [s.bcc] },
  };
  const whatsapp = { configured: true, async sendTemplate(m) { sentWa.push(m); return { id: 'w1' }; } };
  const n = new AppointmentNotices({ pool, client, mailService, whatsapp });
  const evId = '11111111-2222-3333-4444-555555555555';
  const ev = { title: 'Plaatsing warmtepomp', date: '2026-12-16', endDate: '2026-12-16', start: '08:00', end: '12:00', customer: { type: 'contact', id: 'c1' }, dealId: null };

  // zonder klant: niets en een duidelijke fout als er iets gevraagd is
  await assert.rejects(() => n.notify('x1', { ...ev, customer: null }, { mail: true }), /klant/);
  assert.deepStrictEqual(await n.notify('x1', { ...ev, customer: null }, {}), { mail: null, whatsapp: null });

  const out = await n.notify(evId, ev, { mail: true, whatsapp: true, author: 'Steven' });
  assert.ok(out.mail.sent, JSON.stringify(out));
  assert.strictEqual(sentMails.length, 1);
  assert.deepStrictEqual(sentMails[0].to, ['jan@peeters.be']);
  assert.ok(sentMails[0].subject.includes('16 december 2026'), sentMails[0].subject);
  assert.ok(sentMails[0].html.includes('woensdag 16 december 2026 van 8:00 tot 12:00'), sentMails[0].html);
  assert.ok(sentMails[0].html.startsWith('Beste Jan'), sentMails[0].html.slice(0, 40));
  assert.strictEqual(pool.mails[0].status, 'sent');

  assert.strictEqual(pool.mails[0].code, 'afs');
  // merkteken "bevestigd" in de Planning: enkel voor het tijdstip dat de klant kent
  const isOk = async (id, e) => (await n.agreed([{ id, ...e }])).has(id);
  assert.ok(await isOk(evId, ev));
  assert.ok(!(await isOk(evId, { ...ev, date: '2026-12-17' })), 'verzet zonder mail: niet meer bevestigd');
  // afspraak verzet: mail "Afspraak gewijzigd" met het vroegere tijdstip (uit wat de Planning doorgeeft)
  const moved = await n.notify(evId, { ...ev, start: '09:30', end: '12:00' }, { mail: true, changed: true, previous: { date: '2026-12-16', start: '08:00', end: '12:00' } });
  assert.ok(moved.mail.sent);
  assert.ok(await isOk(evId, { ...ev, start: '9:30' }) && !(await isOk(evId, ev)));
  assert.strictEqual(pool.mails[1].code, 'afsw');
  assert.ok(/gewijzigd/i.test(sentMails[1].subject + sentMails[1].html), sentMails[1].subject);
  assert.ok(sentMails[1].html.includes('van 9:30 tot 12:00') && sentMails[1].html.includes('Voorheen: woensdag 16 december 2026 om 8:00.'), sentMails[1].html);
  assert.strictEqual(previousText(null, ev), null);
  assert.strictEqual(previousText({ date: '2026-12-16', start: '08:00', end: '12:00' }, ev), null, 'niets gewijzigd: geen "voorheen"');
  await n.notify(evId, ev, { whatsapp: true }); // terug naar het oorspronkelijke uur voor de rest van de test
  sentMails.length = 1;

  // herinnering: niet overdag, wel 's avonds de dag ervoor, en maar één keer
  assert.ok((await n.runReminders(new Date('2026-12-15T10:00:00Z'))).skipped);
  assert.ok((await n.runReminders(new Date('2026-12-14T18:00:00Z'))).due === 0); // twee dagen ervoor: niets
  const r = await n.runReminders(new Date('2026-12-15T17:05:00Z')); // 18:05 Brussel
  assert.strictEqual(r.sent, 1);
  assert.strictEqual(sentWa[0].to, '32475123456');
  assert.strictEqual(sentWa[0].template, 'herinnering_afspraak');
  assert.deepStrictEqual(sentWa[0].params, ['Beste Jan', 'woensdag 16 december 2026', 'van 8:00 tot 12:00']);
  assert.strictEqual((await n.runReminders(new Date('2026-12-15T17:10:00Z'))).sent, 0);

  // verzet naar een latere dag: herinnering opnieuw gepland
  await n.notify(evId, { ...ev, date: '2026-12-18', endDate: '2026-12-18' }, { whatsapp: true });
  assert.strictEqual(pool.rows.get(evId).wa_status, null);
  // Teamleader zegt nog 16/12 -> afspraak klopt niet meer -> overslaan, niets versturen
  const r2 = await n.runReminders(new Date('2026-12-17T18:00:00Z'));
  assert.strictEqual(r2.sent, 0);
  assert.strictEqual(pool.rows.get(evId).wa_status, 'skipped');

  // geannuleerd: niets meer
  await n.notify('l7', { ...ev, date: '2026-12-20', endDate: '2026-12-20' }, { whatsapp: true });
  await n.cancel('l7');
  assert.strictEqual(pool.rows.get('l7').wa_status, 'skipped');

  // uitnodiging ("past dit?"): mail afv, wacht op bevestiging, geen WhatsApp tot de klant bevestigt
  const invId = 'L99';
  const invEv = { ...ev, date: '2026-12-22', endDate: '2026-12-22' };
  const before = sentMails.length;
  const io = await n.notify(invId, invEv, { invite: true, whatsapp: true, author: 'Steven' });
  assert.ok(io.mail.sent && io.invite && io.invite.pending, JSON.stringify(io));
  assert.strictEqual(pool.mails[pool.mails.length - 1].code, 'afv');
  assert.ok(/past dit/i.test(sentMails[before].html), sentMails[before].html);
  assert.ok(pool.rows.get(invId).invite_at && !pool.rows.get(invId).confirmed_at);
  assert.strictEqual((await n.runReminders(new Date('2026-12-21T17:05:00Z'))).due, 0, 'onbevestigd: geen herinnering');
  assert.ok(!(await isOk(invId, invEv)), 'uitnodiging alleen is geen bevestiging');
  // klant belt: bevestigd + bevestigingsmail (afs)
  const co = await n.confirm(invId, { mail: true, author: 'Isabel' });
  assert.ok(co.confirmed && co.mail.sent, JSON.stringify(co));
  assert.strictEqual(pool.mails[pool.mails.length - 1].code, 'afs');
  assert.strictEqual(pool.rows.get(invId).confirmed_by, 'Isabel');
  assert.ok(await isOk(invId, invEv));
  assert.strictEqual((await n.runReminders(new Date('2026-12-21T17:05:00Z'))).sent, 1, 'bevestigd: herinnering vertrekt');
  await assert.rejects(() => n.confirm('geen', {}), /geen uitnodiging/);
  assert.ok(T.DEFAULT_TEMPLATES.afv && T.MAIL_PHASES.some((x) => x.code === 'afv'));

  // WhatsApp niet gekoppeld: de planner doet niets
  const off = new AppointmentNotices({ pool, client, mailService, whatsapp: { configured: false } });
  assert.ok((await off.runReminders(new Date('2026-12-15T17:05:00Z'))).skipped);

  // instellingen
  await assert.rejects(() => n.saveWaSettings({ template: 'Herinnering Afspraak' }), /kleine letters/);
  assert.strictEqual((await n.saveWaSettings({ template: 'afspraak_morgen', language: 'nl_BE' })).language, 'nl_BE');
  // waarvoor komen we: niet de klantnaam
  const { purposeOf } = require('../src/planning/appointmentNotices');
  assert.strictEqual(purposeOf({ title: 'Sofie Vanooteghem', customer: { name: 'Sofie Vanooteghem' } }, { dealTitle: 'Warmtepomp lucht-water Vanooteghem Sofie' }), 'warmtepomp lucht-water');
  assert.strictEqual(purposeOf({ title: 'Onderhoud warmtepomp - Sofie Vanooteghem', customer: { name: 'Sofie Vanooteghem' } }, {}), 'onderhoud warmtepomp');
  assert.strictEqual(purposeOf({ title: 'Fam. Janssens' }, { names: ['Janssens'] }), 'een bezoek ter plaatse');
  console.log('appointmentNotices OK');
})().catch((e) => { console.error(e); process.exit(1); });
