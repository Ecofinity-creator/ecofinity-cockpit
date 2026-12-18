const assert = require('assert');
const { AppointmentReplyWatcher } = require('../src/planning/appointmentReplyWatcher');

// antwoord op een uitnodiging uit de Planning: akkoord -> bevestigd, anders nakijken
(async () => {
  const seen = []; const confirms = []; const replies = []; const notes = [];
  const pool = { async query(sql, p) {
    if (/SELECT 1 FROM mail_followup_seen/.test(sql)) return { rows: [] };
    if (/INSERT INTO mail_followup_seen/.test(sql)) { seen.push(p[0]); return { rows: [] }; }
    if (/FROM project_appointments/.test(sql)) return { rows: [] };
    throw new Error(`onverwacht: ${sql}`);
  } };
  const w = new AppointmentReplyWatcher({ mailer: {}, mailbox: 'info@ecofinity.eu', pool, appointments: {}, mailService: {}, notes: { async addDealNote(d, t) { notes.push([d, t]); } } });
  w.notices = {
    async pendingInvitesFor(a) { return a === 'jan@x.be' ? [{ event_id: 'L5', deal_id: 'd1' }] : []; },
    async confirm(id, o) { confirms.push([id, o]); return { confirmed: true, mail: { sent: true } }; },
    async setReply(id, r) { replies.push([id, r]); },
  };
  let body = 'Ok, dat past prima!';
  w._messageText = async () => body;
  const stats = () => ({ replies: 0, confirmed: 0, mailed: 0, review: 0, errors: [] });
  const s1 = stats();
  await w._handle({ id: 'm1', from: { emailAddress: { address: 'Jan@x.be' } }, subject: 'RE: Voorstel afspraak – maandag 22 december 2026' }, s1);
  assert.strictEqual(s1.confirmed, 1); assert.strictEqual(confirms[0][0], 'L5'); assert.strictEqual(replies[0][1].status, 'auto-confirmed+mail');
  assert.strictEqual(notes[0][0], 'd1');
  body = 'Kan het niet later in de week?';
  const s2 = stats();
  await w._handle({ id: 'm2', from: { emailAddress: { address: 'jan@x.be' } }, subject: 'RE: Voorstel afspraak' }, s2);
  assert.strictEqual(s2.review, 1); assert.strictEqual(confirms.length, 1); assert.ok(/^review/.test(replies[1][1].status));
  // onbekende afzender: niets
  const s3 = stats();
  await w._handle({ id: 'm3', from: { emailAddress: { address: 'iemand@y.be' } }, subject: 'RE: Voorstel afspraak' }, s3);
  assert.strictEqual(s3.replies, 0);
  console.log('APPOINTMENT INVITE REPLY OK');
})().catch((e) => { console.error(e); process.exit(1); });
