const assert = require('assert');
const { WhatsAppClient, DEFAULT_REMINDER_TEXT } = require('../src/whatsapp/whatsappClient');
const { AppointmentNotices } = require('../src/planning/appointmentNotices');

// standaardtekst: geen veld helemaal vooraan of achteraan (Meta weigert dat)
assert.ok(!/^\{/.test(DEFAULT_REMINDER_TEXT) && !/\}[\s.!?]*$/.test(DEFAULT_REMINDER_TEXT));

(async () => {
  // --- versturen via Telnyx ---
  const calls = [];
  const templates = [];
  const http = { async request(o) {
    calls.push(o);
    if (o.method === 'get' && o.url.endsWith('/whatsapp/business_accounts')) return { data: { data: [{ id: 'int-1', waba_id: 'W123' }] } };
    if (o.method === 'get' && o.url.endsWith('/whatsapp/message_templates')) return { data: { data: templates.filter((t) => t.name === o.params['filter[search]']) } };
    if (o.method === 'post' && o.url.endsWith('/whatsapp/message_templates')) { templates.push({ name: o.data.name, status: 'PENDING' }); return { data: { data: {} } }; }
    return { data: { data: { id: 'm1' } } };
  } };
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

  // --- tekst aanpassen: velden -> {{n}}, sjabloon zonder knoppen, pas actief na goedkeuring ---
  const settings = {};
  const pool = { async query(sql, p) {
    if (/^SELECT value FROM settings/.test(sql)) return { rows: settings[p[0]] ? [{ value: settings[p[0]] }] : [] };
    if (/^INSERT INTO settings/.test(sql)) { settings[p[0]] = JSON.parse(p[1]); return { rows: [] }; }
    throw new Error(sql);
  } };
  const n = new AppointmentNotices({ pool, client: null, mailService: null, whatsapp: wa });
  await assert.rejects(n.submitWaText('{aanspreking}, we komen morgen {datum} langs.'), /begin of einde/);
  await assert.rejects(n.submitWaText('Hallo {naam}, we komen morgen {datum} langs. Tot dan!'), /Onbekend veld/);
  const saved = await n.submitWaText('Hallo! {aanspreking}, op {datum} {uur} komen we langs, {aanspreking}. Tot dan!');
  const post = calls.find((c) => c.method === 'post' && c.url.endsWith('/whatsapp/message_templates'));
  assert.strictEqual(post.data.waba_id, 'W123');
  assert.strictEqual(post.data.category, 'UTILITY');
  assert.strictEqual(post.data.components.length, 1, 'geen knoppen');
  assert.strictEqual(post.data.components[0].text, 'Hallo! {{1}}, op {{2}} {{3}} komen we langs, {{1}}. Tot dan!');
  assert.deepStrictEqual(post.data.components[0].example.body_text[0], ['Beste Steven', 'maandag 14/12/2026', 'van 8:00 tot 12:00']);
  assert.ok(/^herinnering_afspraak_\d{12}$/.test(saved.pending.name));

  let cfg = await n.config();
  assert.strictEqual(cfg.wa.template, 'herinnering_afspraak', 'nog niet goedgekeurd: oude blijft actief');
  assert.strictEqual(cfg.wa.pending.status, 'PENDING');
  templates[0].status = 'APPROVED';
  cfg = await n.config();
  assert.strictEqual(cfg.wa.template, saved.pending.name, 'goedgekeurd: nieuwe tekst actief');
  assert.strictEqual(cfg.wa.pending, null);
  assert.deepStrictEqual(n._params(await n.waSettings(), { aanspreking: 'A', datum: 'D', uur: 'U' }), ['A', 'D', 'U']);
  // wie komt langs: één voornaam, enkel van de lijst (Arne, Jeffrey, Steven, Matthias, Peter)
  const agenda = { async lookups() { return { users: [{ id: 'u1', name: 'Koen Van Damme' }, { id: 'u2', name: 'Jeffrey Peeters' }, { id: 'u3', name: 'Arne De Smet' }] }; },
    async _memberNames(ids) { return new Map(ids.map((i) => [i, 'Peter Stagiair'])); } };
  const n2 = new AppointmentNotices({ pool, client: null, mailService: null, whatsapp: wa, agenda });
  assert.strictEqual(await n2._whoNames({ tlUserIds: ['u1', 'u2', 'u3'], extraIds: [] }), 'Jeffrey', 'Koen staat niet op de lijst; Jeffrey is de eerste die wel');
  assert.strictEqual(await n2._whoNames({ tlUserIds: ['u1'], extraIds: [7] }), 'Peter');
  assert.strictEqual(await n2._whoNames({ tlUserIds: ['u1'], extraIds: [] }), null);
  await n2.saveWaSettings({ enabled: true, template: 'herinnering_afspraak', language: 'nl', names: ['Koen'] });
  assert.strictEqual(await n2._whoNames({ tlUserIds: ['u2', 'u1'], extraIds: [] }), 'Koen', 'lijst aanpasbaar');
  const s2 = { vars: ['aanspreking', 'technieker', 'afspraak'] };
  assert.deepStrictEqual(n2._params(s2, { aanspreking: 'A', datum: 'D', uur: 'U', technieker: 'Arne', afspraak: 'plaatsing' }), ['A', 'Arne', 'plaatsing']);
  console.log('telnyxWhatsapp.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
