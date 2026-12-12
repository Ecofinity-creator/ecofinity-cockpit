const assert = require('assert');
const crypto = require('crypto');
const { verifyTelnyx, parseInbound } = require('../src/webhooks/telnyxWhatsapp');
const { WhatsAppClient, REMINDER_TEMPLATE } = require('../src/whatsapp/whatsappClient');
const { AppointmentNotices } = require('../src/planning/appointmentNotices');

// --- handtekening (Ed25519 over "timestamp|body") ---
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pub64 = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'); // ruwe 32 bytes, zoals in het Telnyx-portaal
const body = Buffer.from('{"data":{"event_type":"message.received"}}');
const ts = String(Math.floor(Date.now() / 1000));
const sig = crypto.sign(null, Buffer.concat([Buffer.from(`${ts}|`), body]), privateKey).toString('base64');
assert.strictEqual(verifyTelnyx({ rawBody: body, signature: sig, timestamp: ts, publicKey: pub64 }), true);
assert.strictEqual(verifyTelnyx({ rawBody: Buffer.from('{"x":1}'), signature: sig, timestamp: ts, publicKey: pub64 }), false, 'andere body');
assert.strictEqual(verifyTelnyx({ rawBody: body, signature: sig, timestamp: String(Number(ts) - 1000), publicKey: pub64 }), false, 'te oud');
assert.strictEqual(verifyTelnyx({ rawBody: body, signature: sig, timestamp: ts, publicKey: null }), false, 'geen sleutel');

// --- inkomend bericht lezen ---
const ev = (b) => ({ data: { event_type: 'message.received', payload: { from: { phone_number: '+32475123456' }, body: b } } });
assert.deepStrictEqual(parseInbound(ev({ type: 'button', button: { text: 'OK, tot morgen', payload: 'OK, tot morgen' } })), { from: '+32475123456', text: 'OK, tot morgen' });
assert.deepStrictEqual(parseInbound(ev({ type: 'text', text: { body: 'Kan het een uur later?' } })), { from: '+32475123456', text: 'Kan het een uur later?' });
assert.strictEqual(parseInbound({ data: { event_type: 'message.sent', payload: {} } }), null);

// --- sjabloon: Meta weigert een variabele aan het begin of einde ---
assert.ok(!/^\{\{/.test(REMINDER_TEMPLATE.body) && !/\}\}$/.test(REMINDER_TEMPLATE.body.trim()));
assert.strictEqual((REMINDER_TEMPLATE.body.match(/\{\{\d\}\}/g) || []).length, REMINDER_TEMPLATE.example.length);

(async () => {
  // --- versturen via Telnyx ---
  const calls = [];
  const http = { async request(o) { calls.push(o); return { data: { data: { id: 'm1' } } }; } };
  const wa = new WhatsAppClient({ telnyxKey: 'KEY', token: null, phoneNumberId: null, http });
  assert.strictEqual(wa.provider, 'telnyx');
  const r = await wa.sendTemplate({ to: '32475123456', template: 'herinnering_afspraak', language: 'nl', params: ['Beste Jan', 'woensdag 16/12/2026', 'om 8:00'] });
  assert.strictEqual(r.id, 'm1');
  assert.strictEqual(calls[0].url, 'https://api.telnyx.com/v2/messages/whatsapp');
  assert.strictEqual(calls[0].data.from, '+3255495865');
  assert.strictEqual(calls[0].data.to, '+32475123456');
  assert.deepStrictEqual(calls[0].data.whatsapp_message.template.language, { policy: 'deterministic', code: 'nl' });
  assert.strictEqual(calls[0].data.whatsapp_message.template.components[0].parameters[2].text, 'om 8:00');
  assert.strictEqual(calls[0].headers.Authorization, 'Bearer KEY');

  // --- antwoord van de klant koppelen aan de afspraak ---
  const rows = { e1: { event_id: 'e1', wa_to: '32475123456', wa_status: 'sent', date: '2026-12-16' } };
  const confirmed = [];
  const pool = { async query(sql, p) {
    if (/FROM appointment_notices WHERE wa_to/.test(sql)) return { rows: Object.values(rows).filter((x) => x.wa_to === p[0] && x.wa_status === 'sent' && x.date >= p[1]) };
    if (/UPDATE appointment_notices SET wa_reply/.test(sql)) { Object.assign(rows[p[0]], { wa_reply: p[1], wa_reply_text: p[2] }); return { rows: [] }; }
    if (/FROM project_appointments WHERE event_id/.test(sql)) return { rows: p[0] === 'e1' ? [{ project_id: 'P1' }] : [] };
    throw new Error(sql);
  } };
  const appointments = { async setConfirmed(id, o) { confirmed.push([id, o.author]); } };
  const n = new AppointmentNotices({ pool, client: null, mailService: null, whatsapp: wa, appointments });
  const now = new Date('2026-12-15T18:30:00Z');
  assert.deepStrictEqual(await n.handleReply({ from: '+32475123456', text: 'OK, tot morgen' }, now), { matched: true, eventId: 'e1', reply: 'ok' });
  assert.deepStrictEqual(confirmed, [['P1', 'klant via WhatsApp']]);
  assert.strictEqual((await n.handleReply({ from: '+32475123456', text: 'Graag verzetten' }, now)).reply, 'verzetten');
  assert.strictEqual((await n.handleReply({ from: '+32475123456', text: 'Mag het een uur later?' }, now)).reply, 'bericht');
  assert.strictEqual(confirmed.length, 1, 'enkel OK bevestigt');
  assert.deepStrictEqual(await n.handleReply({ from: '+32499000000', text: 'OK' }, now), { matched: false });
  assert.deepStrictEqual(await n.handleReply({ from: '+32475123456', text: 'OK' }, new Date('2026-12-20T10:00:00Z')), { matched: false }, 'afspraak voorbij');
  console.log('telnyxWhatsapp.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
