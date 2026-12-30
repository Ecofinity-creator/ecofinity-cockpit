const assert = require('assert');
const { AwaitReplyService, tagDays, classify, bareSubject, cleanSettings } = require('../src/mail/awaitReplyService');
const A = (a, name) => ({ emailAddress: { address: a, name: name || a } });
assert.strictEqual(tagDays({ bccRecipients: [A('Steven+10@Ecofinity.eu')] }, 'steven@ecofinity.eu'), 10); for (const a of ['steven@ecofinity.eu', 'isabel+5@ecofinity.eu', 'steven+5@gmail.com', 'steven+0@ecofinity.eu', 'steven+x@ecofinity.eu']) assert.strictEqual(tagDays({ bccRecipients: [A(a)] }, 'steven@ecofinity.eu'), null);
assert.strictEqual(bareSubject('RE: Antw: FW:  Prijs  boiler'), 'prijs boiler');
const it0 = { conversation_id: 'c1', subject: 'Prijs boiler', to_emails: ['jan@maes.be'], cc_emails: [], sent_at: '2027-01-04T09:00:00Z' }; const m0 = (x) => ({ conversationId: 'zz', subject: 'iets', from: A('jan@maes.be'), receivedDateTime: '2027-01-05T09:00:00Z', ...x });
assert.strictEqual(classify(it0, m0({ conversationId: 'c1' })), 'antwoord'); assert.strictEqual(classify(it0, m0({ subject: 'RE: prijs boiler' })), 'antwoord', 'nieuw gesprek, zelfde onderwerp'); assert.strictEqual(classify(it0, m0({ subject: 'Antw: Prijs boiler', from: A('els@maes.be') })), 'antwoord', 'collega antwoordt');
assert.strictEqual(classify(it0, m0()), 'nakijken'); assert.strictEqual(classify(it0, m0({ from: A('x@ander.be') })), null); assert.strictEqual(classify(it0, m0({ subject: 'Prijs boiler', from: A('x@ander.be') })), null, 'onbekende met zelfde onderwerp'); assert.strictEqual(classify(it0, m0({ conversationId: 'c1', receivedDateTime: '2027-01-04T08:00:00Z' })), null, 'ouder dan de mail');
assert.strictEqual(classify(it0, m0({ conversationId: 'c1', subject: 'Automatisch antwoord: Prijs boiler' })), 'automatisch'); assert.strictEqual(classify(it0, m0({ from: A('postmaster@maes.be'), subject: 'Undeliverable: Prijs boiler' })), 'bounce');
assert.strictEqual(classify(it0, m0({ from: A('els@maes.be'), subject: 'Offerte 88' })), 'nakijken', 'collega, ander onderwerp'); assert.strictEqual(classify(it0, m0({ from: A('nieuwsbrief@maes.be') })), null);
const al = { ...it0, answerers: ['els@gmail.com', '@holding.eu'] }; assert.strictEqual(classify(al, m0({ from: A('els@gmail.com'), subject: 'RE: Prijs boiler' })), 'antwoord'); assert.strictEqual(classify(al, m0({ from: A('x@sales.holding.eu') })), 'nakijken'); assert.strictEqual(classify(al, m0({ from: A('x@nietholding.eu') })), null); assert.strictEqual(classify(it0, m0({ from: A('els@gmail.com') })), null);
assert.throws(() => cleanSettings({ first: ' ' }), (e) => e.status === 400); assert.deepStrictEqual([cleanSettings({ days: 0, max: 9 }).days, cleanSettings({ max: 0 }).max], [5, 0]);

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('AWAIT REPLY TESTS OK (zonder database)'); return; }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const wipe = async () => { await pool.query('DELETE FROM awaited_mails'); await pool.query('DELETE FROM awaited_reply_from'); await pool.query("DELETE FROM settings WHERE key IN ('await_reply','await_reply_cursor')"); };
  await wipe(); let box = []; let down = false; const out = []; let refuse = null; const own = [];
  const graph = async (url) => {
    if (down) throw new Error('graph plat'); const one = /messages\/([^?]+)\?/.exec(url); if (one) return /uniqueBody/.test(url) ? { uniqueBody: { content: 'Beste, graag prijs <2 stuks>' } } : box.find((m) => m.id === decodeURIComponent(one[1]));
    const since = /ge\+([^&]+)/.exec(url)[1]; return { value: box.filter((m) => m.receivedDateTime >= since && (!/sentitems/.test(url) || m.from.emailAddress.address === 'steven@ecofinity.eu')) };
  };
  const mk = () => new AwaitReplyService({ pool, mailbox: 'steven@ecofinity.eu', graph, mailer: { configured: true, send: async (m) => { if (refuse) throw new Error(refuse); out.push(m); } }, mailService: { mailer: { send: async (m) => own.push(m) }, _compose: async (t) => ({ html: `<p>${t}</p>`, attachments: [] }) },
    funnelActive: async (a) => a.includes('klant@reeks.be'), closures: { active: async () => [{ from: '2027-01-20', to: '2027-01-21' }] } });
  let s = mk(); const at = (d, h = '10:00') => new Date(`${d}T${h}:00+01:00`);
  const sent = (id, day, to, x = {}) => ({ id: `graph-id-${id}`, internetMessageId: `<${id}@eco>`, conversationId: `c-${id}`, subject: `Prijs ${id}`, from: A('steven@ecofinity.eu'), toRecipients: [A(to, 'Jan Maes')], ccRecipients: [], bccRecipients: [A('steven+5@ecofinity.eu')], sentDateTime: `${day}T08:00:00Z`, receivedDateTime: `${day}T08:00:00Z`, bodyPreview: 'graag prijs', ...x });
  const inn = (conv, day, from, x = {}) => ({ id: `in-${conv}-${day}`, internetMessageId: `<in-${conv}-${day}>`, conversationId: conv, subject: 'RE: x', from: A(from), receivedDateTime: `${day}T09:30:00Z`, bodyPreview: 'hier is de prijs', ...x });
  const get = async (n) => (await s.list()).items.find((i) => i.subject === `Prijs ${n}`); const rem = () => pool.query("UPDATE settings SET value = '{\"at\":\"2027-01-01T00:00:00Z\"}' WHERE key = 'await_reply_cursor'");

  await s.run(at('2027-01-04', '09:05')); box = [sent('a', '2027-01-04', 'jan@maes.be'), sent('b', '2027-01-04', 'piet@pee.be'), sent('c', '2027-01-04', 'klant@reeks.be'), sent('d', '2027-01-04', 'x@y.be', { bccRecipients: [] }), sent('e', '2027-01-04', 'steven@ecofinity.eu')];
  let r = await s.run(at('2027-01-04', '09:10')); assert.strictEqual(r.added, 3, 'enkel gemerkte mails naar buiten'); await s.run(at('2027-01-04', '09:12')); assert.strictEqual((await s.list()).items.length, 3, 'geen dubbels');
  assert.strictEqual((await get('a')).dueOn, '2027-01-09'); assert.strictEqual((await get('c')).autoRemind, false);
  // zaterdag: niets; maandag: ochtendmail, dan pas om 13 u; b antwoordde intussen
  box.push(inn('c-b', '2027-01-08', 'piet@pee.be')); await s.run(at('2027-01-09')); assert.strictEqual(own.length + out.length, 0); assert.strictEqual((await get('b')).status, 'antwoord');
  await s.run(at('2027-01-11', '07:00')); assert.strictEqual(own.length, 0); await s.run(at('2027-01-11', '07:35')); assert.strictEqual(own.length, 1); assert.match(own[0].html, /Prijs a/); assert.match(own[0].html, /Tijd om te bellen[\s\S]*Prijs c/); await s.run(at('2027-01-11', '12:55')); assert.deepStrictEqual([own.length, out.length], [1, 0]);
  // mailbox onleesbaar: geen herinnering
  down = true; await s.run(at('2027-01-11', '13:00')); assert.strictEqual(out.length, 0); down = false;
  await s.run(at('2027-01-11', '13:05')); assert.strictEqual(out.length, 1); assert.deepStrictEqual([out[0].to, out[0].subject, out[0].inReplyTo], [['jan@maes.be'], 'RE: Prijs a', '<a@eco>']); assert.match(out[0].html, /04\/01\/2027 stuurde ik/); assert.match(out[0].html, /&lt;2 stuks&gt;/);
  box.push(sent('a2', '2027-01-11', 'jan@maes.be', { conversationId: 'c-a', bccRecipients: [], subject: 'RE: Prijs a' })); await s.run(at('2027-01-11', '13:10')); assert.strictEqual(out.length, 1); assert.deepStrictEqual([(await get('a')).reminders, (await get('a')).dueOn], [1, '2027-01-16']);
  // tweede herinnering, met eigen tekst; daarna bellen
  await s.act((await get('a')).id, { action: 'tekst', text: 'Hello Jan' }); s = mk(); await s.run(at('2027-01-18', '08:00')); await s.run(at('2027-01-18', '09:30')); assert.strictEqual(out.length, 1); await s.run(at('2027-01-18', '13:30')); assert.match(out[1].html, /Hello Jan/);
  await s.run(at('2027-01-25', '08:00')); assert.strictEqual((await get('a')).status, 'bellen'); await s.run(at('2027-01-25', '14:00')); assert.strictEqual(out.length, 2, 'na het maximum enkel bellen');
  // late aankondiging: eerst twee uur wachten; tijdens sluiting niets
  box.push(sent('f', '2027-01-14', 'f@f.be'), sent('g', '2027-01-14', 'g@g.be')); await rem(); await s.run(at('2027-01-20', '10:00')); await s.run(at('2027-01-20', '14:00')); assert.strictEqual(out.length, 2, 'gesloten'); await s.run(at('2027-01-22', '12:30')); await s.run(at('2027-01-22', '13:30')); assert.strictEqual(out.length, 2);
  // uitstellen houdt tegen; geweigerd door Microsoft: fout, en opnieuw mogelijk
  await s.act((await get('g')).id, { action: 'uitstellen', days: 4 }, null, at('2027-01-22', '14:00')); refuse = 'Microsoft 365 weigerde de mail: denied'; r = await s.run(at('2027-01-22', '14:35')); assert.strictEqual(r.errors.length, 1); assert.strictEqual((await get('f')).status, 'fout'); refuse = null;
  await s.act((await get('f')).id, { action: 'nu', text: 'Nog eens' }, 'Steven', at('2027-01-22', '15:00')); assert.strictEqual(out.length, 3); assert.deepStrictEqual([(await get('f')).status, (await get('f')).reminders, (await get('g')).dueOn], ['wacht', 1, '2027-01-26']);
  // net voor het versturen kwam er antwoord
  box.push(inn('c-f', '2027-01-23', 'f@f.be')); await assert.rejects(s.act((await get('f')).id, { action: 'nu', text: 'x' }, 'S', at('2027-01-23', '11:00')), /antwoord binnen/); assert.strictEqual(out.length, 3);
  // achteraf opvolgen: het antwoord dat er al was, telt
  box.push(inn('c-d', '2027-01-06', 'x@y.be')); assert.ok((await s.recent({ days: 14 })).items); assert.strictEqual((await s.add({ graphId: 'graph-id-d', days: 5 })).status, 'antwoord'); await assert.rejects(s.add({ graphId: 'graph-id-d', days: 5 }), (e) => e.status === 409); await assert.rejects(s.add({ graphId: 'graph-id-e', days: 5 }), (e) => e.status === 409);
  await s.act((await get('d')).id, { action: 'wachten', days: 3 }, null, at('2027-01-25')); assert.deepStrictEqual([(await get('d')).status, (await get('d')).dueOn], ['wacht', '2027-01-28']);
  for (const b of [{ action: 'x' }, { action: 'uitstellen', days: 0 }]) await assert.rejects(s.act((await get('g')).id, b), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  // centraal adres: iemand anders antwoordt
  await wipe(); box = [sent('h', '2027-02-01', 'prijzen@groot.be'), sent('k', '2027-02-01', 'prijzen@groot.be'), inn('nieuw', '2027-02-02', 'els@holding.eu', { subject: 'Offerte 88' })]; for (const n of ['h', 'k']) await s.add({ graphId: `graph-id-${n}`, days: 5 }); // eslint-disable-line no-await-in-loop
  assert.strictEqual((await get('h')).status, 'wacht'); const hid = (await get('h')).id;
  for (const from of ['@gmail.com', 'geen adres', 'isabel@ecofinity.eu', '']) await assert.rejects(s.act(hid, { action: 'van', from }), (e) => e.status === 400); // eslint-disable-line no-await-in-loop
  assert.strictEqual((await s.act(hid, { action: 'van', from: '@Holding.eu' })).status, 'nakijken', 'wat al binnen was telt meteen'); assert.deepStrictEqual((await get('k')).answerers, ['@holding.eu'], 'onthouden voor elke mail naar dat adres');
  await s.act(hid, { action: 'nietvan', from: '@holding.eu' }); assert.deepStrictEqual((await get('h')).answerers, []);
  const got = (await s.received(hid)).items; assert.strictEqual(got.length, 1); box[2].id = 'graph-in-nieuw'; await s.act(hid, { action: 'antwoord', graphId: 'graph-in-nieuw' }); assert.deepStrictEqual([(await get('h')).status, (await get('h')).replyFrom, (await get('k')).answerers], ['antwoord', 'els@holding.eu', ['els@holding.eu']]);
  // antwoord op de ene zaak zet de andere bij dezelfde firma niet op nakijken
  const w = await s._withFrom((await pool.query("SELECT * FROM awaited_mails WHERE subject = 'Prijs k'")).rows); const two = [{ ...w[0], id: 0, conversation_id: 'cc', status: 'wacht' }, w[0]]; await s._incoming(inn('cc', '2027-02-03', 'els@holding.eu'), two); assert.deepStrictEqual(two.map((x) => x.status), ['antwoord', 'wacht']);
  // mail naar een collega: volgen, en enkel zijn antwoord telt; een collega die meeschrijft bij een klant is geen antwoord
  await wipe(); box = [sent('m', '2027-02-01', 'isabel@ecofinity.eu'), sent('n', '2027-02-01', 'klant@ext.be'), inn('c-n', '2027-02-02', 'isabel@ecofinity.eu'), inn('ander', '2027-02-02', 'isabel@ecofinity.eu', { subject: 'Iets anders' })]; for (const n of ['m', 'n']) await s.add({ graphId: `graph-id-${n}`, days: 5 }); // eslint-disable-line no-await-in-loop
  assert.deepStrictEqual([(await get('m')).status, (await get('n')).status], ['wacht', 'wacht']); box.push(inn('c-m', '2027-02-03', 'isabel@ecofinity.eu')); assert.strictEqual(await s._recheck((await get('m')).id), 'antwoord');
  box.push(inn('c-n', '2027-02-04', 'microsoftexchange329e@ecofinity.eu', { subject: 'Onbestelbaar: Prijs n' })); assert.strictEqual(await s._recheck((await get('n')).id), 'fout');
  // nu controleren: leest, verstuurt niets
  box.push(sent('p', '2027-02-04', 'p@p.be')); const before = out.length; await pool.query("INSERT INTO settings (key, value) VALUES ('await_reply_cursor', '{}') ON CONFLICT DO NOTHING"); await rem(); assert.strictEqual((await s.checkNow(at('2027-02-20', '14:00'))).added, 1); assert.deepStrictEqual([(await get('p')).status, out.length], ['wacht', before]); s._running = true; await assert.rejects(s.checkNow(), (e) => e.status === 409); s._running = false;
  // eigen handtekening
  let l = await s.list(at('2027-01-20')); assert.deepStrictEqual([l.settings.signature.name, l.settings.signature.email, l.closedUntil], ['Steven De Guchteneire', 'steven@ecofinity.eu', '2027-01-21']);
  await s.saveSettings({ signature: { ...l.settings.signature, title: 'Zaakvoerder <x>' } }); await s.test(); const tm = out[out.length - 1]; assert.match(tm.html, /Steven De Guchteneire/); assert.match(tm.html, /Zaakvoerder &lt;x&gt;/); assert.ok(!/Ecofinity-team/.test(tm.html)); assert.strictEqual(tm.attachments[0].isInline, true);
  await assert.rejects(s.saveSettings({ signature: { email: 'x' } }), (e) => e.status === 400);
  await wipe(); await pool.end(); console.log('AWAIT REPLY TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
