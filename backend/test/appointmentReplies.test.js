const assert = require('assert');
const { classifyReply } = require('../src/planning/replyClassifier');
const { AppointmentReplyWatcher } = require('../src/planning/appointmentReplyWatcher');

// --- classificatie ---
for (const t of ['Ok, prima!', 'Dat past perfect voor ons.', 'Akkoord, tot dan.', 'Ja hoor, is goed', 'Goeiedag, dat is in orde. Mvg Jan', 'Perfect, wij zijn thuis.']) {
  assert.strictEqual(classifyReply(t).decision, 'confirm', t);
}
for (const t of ['Die datum past ons niet.', 'Kan het ook een andere dag?', 'Ok maar liever in de namiddag', 'Helaas zijn we dan op vakantie', 'Kunnen jullie ook vroeger komen', '', 'Ik bel u morgen even.', 'Wij kunnen die dag niet']) {
  assert.strictEqual(classifyReply(t).decision, 'review', t);
}

// --- ronde ---
(async () => {
  const settings = new Map(); const seen = new Set();
  const ap = { project_id: 'p1', confirmed_at: null };
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(p[0]) ? [{ value: settings.get(p[0]) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(p[0], JSON.parse(p[1])); return { rows: [] }; }
      if (/FROM mail_followup_seen/.test(sql)) return { rows: seen.has(p[0]) ? [{}] : [] };
      if (/INTO mail_followup_seen/.test(sql)) { seen.add(p[0]); return { rows: [] }; }
      if (/FROM project_appointments a/.test(sql)) return { rows: ap.confirmed_at ? [] : [{ project_id: 'p1', deal_id: 'd1', project_title: 'Warmtepomp lucht/water', deal_title: 'WP', customer: 'Jan', proposed_at: new Date(), to_email: 'jan@telenet.be' }] };
      if (/UPDATE project_appointments SET reply_at/.test(sql)) { Object.assign(ap, { reply_status: p[4], reply_text: p[3] }); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const notes = []; const sent = []; const confirmed = [];
  const appointments = { async setConfirmed(id, o) { confirmed.push(id); ap.confirmed_at = new Date(); return { ok: true }; } };
  const mailService = {
    async preview(id, code, types) { assert.deepStrictEqual(types, ['wp', 'wplw']); return { applicable: true, enabled: true, configured: true, alreadySent: null, to: ['jan@telenet.be'], subject: 'Bevestiging', body: 'tekst', missing: [] }; },
    async send(id, m) { sent.push(m); return { sent: true }; },
  };
  const inbox = [
    { id: 'x1', internetMessageId: '<x1>', subject: 'Nieuwsbrief', from: { emailAddress: { address: 'news@shop.be' } }, receivedDateTime: '2026-12-06T08:00:00Z' },
    { id: 'x2', internetMessageId: '<x2>', subject: 'RE: Voorstel uitvoeringsdatum – Warmtepomp', from: { emailAddress: { address: 'Jan@Telenet.be' } }, receivedDateTime: '2026-12-06T09:00:00Z', bodyPreview: 'Ok, prima!' },
  ];
  let round = 0;
  const fetchImpl = async (url) => {
    let j;
    if (/messages\/x2\?/.test(url)) j = { uniqueBody: { content: 'Ok, prima! Tot dan.\n\nMvg Jan' } };
    else if (/inbox/.test(url)) j = round === 0 ? { value: [], '@odata.deltaLink': 'https://g/inbox/1' } : { value: inbox, '@odata.deltaLink': 'https://g/inbox/2' };
    else j = {};
    return { ok: true, status: 200, json: async () => j };
  };
  const w = new AppointmentReplyWatcher({ mailer: { configured: true, _getToken: async () => 't' }, mailbox: 'info@ecofinity.eu', pool, appointments, mailService, notes: { async addDealNote(id, t) { notes.push({ id, t }); } }, fetchImpl });
  await w.run(); round = 1;
  const st = await w.run();
  assert.strictEqual(st.replies, 1);
  assert.deepStrictEqual(confirmed, ['p1']);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].id, 'd1');
  assert.ok(/Antwoord klant op voorstel uitvoeringsdatum \(jan@telenet\.be\)/.test(notes[0].t));
  assert.ok(/Ok, prima! Tot dan\./.test(notes[0].t));
  assert.strictEqual(ap.reply_status, 'auto-confirmed+mail');
  assert.ok(settings.has('apreply:info@ecofinity.eu:inbox')); // eigen delta-status, los van de mailbox-meelezer
  await w.run(); // zelfde mail niet opnieuw
  assert.strictEqual(notes.length, 1);
  console.log('APPOINTMENT REPLY TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
