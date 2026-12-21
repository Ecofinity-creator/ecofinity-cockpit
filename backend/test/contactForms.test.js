const assert = require('assert');
const { ContactFormService, parseContactForm, buildContact, phoneKey } = require('../src/mail/contactFormService');

// --- formulier zoals in info@ (websiteformulier, afzender noreply@ecofinity.eu) ---
const row = (l, v) => `<tr><td style="font-weight:bold">${l}</td><td>${v}</td></tr>`;
const HTML = `<html><body><table>
${row('Naam', 'Bart Vander Schelden')}${row('Telefoonnummer', '0499172030')}${row('Email', '<a href="mailto:bart.vanderschelden@gmail.com">bart.vanderschelden@gmail.com</a>')}
${row('Straat', 'Heidestraat')}${row('Nummer', '60')}${row('Postcode', '9050')}${row('Stad / gemeente', 'Gent')}
${row('Checkbox werfadres = contactadres', 'Is het zelfde als het contactadres')}${row('Technieken', 'Warmtepomp')}
${row('Bericht', '<p>Beste,</p><p>Mijn ouders (zuidlaan 141) hebben onlangs een airco/warmtepomp bij u besteld.&nbsp;Is het mogelijk om hier ook een offerte te krijgen?</p><p>Alvast bedankt en vriendelijke groet,<br>Bart</p>')}
${row('IP-adres', '194.78.56.81')}${row('Verwijzer', 'https://www.ecofinity.eu/gratis-offerte/')}
</table></body></html>`;

const f = parseContactForm(HTML);
assert.strictEqual(f.name, 'Bart Vander Schelden');
assert.strictEqual(f.email, 'bart.vanderschelden@gmail.com');
assert.strictEqual(f.phone, '0499172030');
assert.strictEqual(f.street, 'Heidestraat');
assert.strictEqual(f.number, '60');
assert.strictEqual(f.postal, '9050');
assert.strictEqual(f.city, 'Gent');
assert.strictEqual(f.techniques, 'Warmtepomp');
assert.ok(/offerte te krijgen\?/.test(f.message) && /\nBart$/.test(f.message));

const c = buildContact(f, { receivedAt: '2026-12-21T10:00:00Z' });
assert.strictEqual(c.first_name, 'Bart');
assert.strictEqual(c.last_name, 'Vander Schelden');
assert.deepStrictEqual(c.emails, [{ type: 'primary', email: 'bart.vanderschelden@gmail.com' }]);
assert.deepStrictEqual(c.telephones, [{ type: 'mobile', number: '0499172030' }]);
assert.deepStrictEqual(c.addresses, [{ type: 'primary', address: { line_1: 'Heidestraat 60', postal_code: '9050', city: 'Gent', country: 'BE' } }]);
assert.ok(/Technieken: Warmtepomp/.test(c.remarks) && /21\/12\/2026/.test(c.remarks) && /Bericht:/.test(c.remarks));
assert.deepStrictEqual(c.tags, ['Website lead']);

// ander werfadres -> leveradres erbij
const f2 = parseContactForm(`<table>${row('Naam', 'An Peeters')}${row('Email', 'an@x.be')}${row('Straat', 'Kerkstraat')}${row('Nummer', '1')}${row('Postcode', '9660')}${row('Stad / gemeente', 'Brakel')}
${row('Checkbox werfadres = contactadres', 'Is niet hetzelfde')}${row('Werfadres straat', 'Molenweg')}${row('Werfadres nummer', '7')}${row('Werfadres postcode', '9700')}${row('Werfadres gemeente', 'Oudenaarde')}</table>`);
const c2 = buildContact(f2, {});
assert.strictEqual(c2.addresses.length, 2);
assert.deepStrictEqual(c2.addresses[1], { type: 'delivery', address: { line_1: 'Molenweg 7', postal_code: '9700', city: 'Oudenaarde', country: 'BE' } });
assert.ok(!c2.telephones);

assert.strictEqual(phoneKey('+32 499 17 20 30'), phoneKey('0499172030'));
assert.strictEqual(phoneKey('0032 55 49 58 65'), '055495865');

// --- service met nep-mailbox, nep-Teamleader en nep-DB ---
function setup({ existing = [], moveFails = false } = {}) {
  const inbox = [
    { id: 'm1', internetMessageId: '<a@x>', receivedDateTime: '2026-12-21T10:00:00Z', body: { content: HTML } },
    { id: 'm2', internetMessageId: '<b@x>', receivedDateTime: '2026-12-21T11:00:00Z', body: { content: '<table><tr><td>Naam</td><td>Jan</td></tr></table>' } },
  ];
  const verwerkt = [];
  let folderMade = 0; let failMove = moveFails;
  const graph = {
    configured: true,
    async request(method, url, body) {
      if (method === 'GET' && /mailFolders\/inbox\/childFolders/.test(url)) return { value: [{ id: 'old', displayName: 'Oud' }] };
      if (method === 'POST' && /mailFolders\/inbox\/childFolders/.test(url)) { folderMade += 1; assert.strictEqual(body.displayName, 'Verwerkt'); return { id: 'verwerkt' }; }
      if (method === 'GET' && /mailFolders\/inbox\/messages/.test(url)) {
        assert.ok(decodeURIComponent(url).includes("from/emailAddress/address eq 'noreply@ecofinity.eu'"));
        return { value: inbox.slice() };
      }
      if (method === 'POST' && /messages\/[^/]+\/move/.test(url)) {
        if (failMove) { failMove = false; throw Object.assign(new Error('tijdelijk'), { status: 503 }); }
        assert.strictEqual(body.destinationId, 'verwerkt');
        const id = decodeURIComponent(url.match(/messages\/([^/]+)\/move/)[1]);
        const i = inbox.findIndex((m) => m.id === id); verwerkt.push(...inbox.splice(i, 1)); return {};
      }
      throw new Error(`onverwacht ${method} ${url}`);
    },
  };
  const added = [];
  const client = {
    async call(endpoint, body) {
      if (endpoint === 'contacts.list') return { data: existing.filter((e) => [e.emails[0].email, '0499172030'].includes(body.filter.term) || body.filter.term === e.emails[0].email) };
      if (endpoint === 'companies.list') return { data: [] };
      if (endpoint === 'contacts.add') { added.push(body); return { data: { type: 'contact', id: `c${added.length}` } }; }
      throw new Error(`onverwacht ${endpoint}`);
    },
  };
  const settings = new Map(); const rows = new Map();
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(p[0]) ? [{ value: JSON.parse(settings.get(p[0])) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(p[0], p[1]); return { rows: [] }; }
      if (/UPDATE contact_form_mails SET fields/.test(sql)) return { rows: [] };
      if (/SELECT status, contact_id, \(fields IS NULL\)/.test(sql)) return { rows: rows.has(p[0]) ? [rows.get(p[0])] : [] };
      if (/INSERT INTO contact_form_mails/.test(sql)) {
        const prev = rows.get(p[0]) || {};
        rows.set(p[0], { message_key: p[0], status: p[5], detail: p[6], contact_id: p[7] || prev.contact_id || null, moved_at: p[8] || prev.moved_at || null, fields: p[9] ? JSON.parse(p[9]) : prev.fields || null, no_fields: !(p[9] || prev.fields) });
        return { rows: [] };
      }
      if (/UPDATE contact_form_mails SET status = 'force'/.test(sql)) { rows.get(p[0]).status = 'force'; return { rows: [] }; }
      if (/SELECT \* FROM contact_form_mails/.test(sql)) return { rows: rows.has(p[0]) ? [rows.get(p[0])] : [] };
      throw new Error(`onverwachte query ${sql}`);
    },
  };
  const svc = new ContactFormService({ graph, client, pool, mailbox: 'info@ecofinity.eu' });
  return { svc, inbox, verwerkt, added, rows, folderMade: () => folderMade };
}

(async () => {
  // voorbeeldmodus (standaard): niets aanmaken, niets verplaatsen
  {
    const t = setup();
    const st = await t.svc.run();
    assert.strictEqual(st.wouldCreate, 1);
    assert.strictEqual(st.unreadable, 1);
    assert.strictEqual(t.added.length, 0);
    assert.strictEqual(t.inbox.length, 2);
    assert.strictEqual(t.rows.get('<a@x>').status, 'preview');
    assert.strictEqual(t.rows.get('<a@x>').fields.city, 'Gent'); // bewaard om open te klappen
    assert.strictEqual(t.rows.get('<b@x>').status, 'unreadable');
  }
  // aan: klant aanmaken + mail naar Postvak IN/Verwerkt (map wordt aangemaakt als ze ontbreekt)
  {
    const t = setup();
    await t.svc.saveSettings({ mode: 'on' });
    const st = await t.svc.run();
    assert.strictEqual(st.created, 1);
    assert.strictEqual(st.moved, 1);
    assert.strictEqual(t.added[0].last_name, 'Vander Schelden');
    assert.deepStrictEqual(t.verwerkt.map((m) => m.id), ['m1']);
    assert.deepStrictEqual(t.inbox.map((m) => m.id), ['m2']); // onleesbaar blijft staan
    assert.strictEqual(t.folderMade(), 1);
    assert.strictEqual(t.rows.get('<a@x>').contact_id, 'c1');
    // tweede ronde: niets dubbel
    const st2 = await t.svc.run();
    assert.strictEqual(st2.created, 0);
    assert.strictEqual(t.added.length, 1);
  }
  // klant bestaat al (zelfde e-mail): niets aanmaken, mail blijft in Postvak IN; "toch aanmaken" kan
  {
    const t = setup({ existing: [{ id: 'x9', first_name: 'Bart', last_name: 'Vander Schelden', emails: [{ email: 'bart.vanderschelden@gmail.com' }], telephones: [] }] });
    await t.svc.saveSettings({ mode: 'on' });
    const st = await t.svc.run();
    assert.strictEqual(st.existing, 1);
    assert.strictEqual(t.added.length, 0);
    assert.strictEqual(t.inbox.length, 2);
    assert.strictEqual(t.rows.get('<a@x>').status, 'existing');
    await t.svc.resolve('<a@x>', 'create');
    assert.strictEqual(t.added.length, 1);
    assert.deepStrictEqual(t.verwerkt.map((m) => m.id), ['m1']);
  }
  // naam van de ouders is GEEN match: enkel e-mail/telefoon tellen
  {
    const t = setup({ existing: [{ id: 'p1', first_name: 'Jozef', last_name: 'Vander Schelden', emails: [{ email: 'ouders@telenet.be' }], telephones: [{ number: '055 11 22 33' }] }] });
    await t.svc.saveSettings({ mode: 'on' });
    await t.svc.run();
    assert.strictEqual(t.added.length, 1);
  }
  // verplaatsen mislukt: klant al aangemaakt, volgende ronde enkel opnieuw verplaatsen (geen dubbele klant)
  {
    const t = setup({ moveFails: true });
    await t.svc.saveSettings({ mode: 'on' });
    const st = await t.svc.run();
    assert.strictEqual(st.created, 1);
    assert.strictEqual(st.moved, 0);
    assert.strictEqual(t.inbox.length, 2);
    const st2 = await t.svc.run();
    assert.strictEqual(st2.moved, 1);
    assert.strictEqual(t.added.length, 1);
    assert.deepStrictEqual(t.verwerkt.map((m) => m.id), ['m1']);
  }
  console.log('contactForms.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
