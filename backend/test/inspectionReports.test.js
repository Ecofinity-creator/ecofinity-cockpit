const assert = require('assert');
const { PDFDocument } = require('pdf-lib');
const { parseReport, schemaPages, matchProjects, extractPages, pdfText } = require('../src/inspections/reportParser');
const { InspectionReportService } = require('../src/inspections/inspectionReportService');
const T = require('../src/mail/mailTemplates');
const CustomerMailService = require('../src/mail/customerMailService');

// Zelfde opbouw als een echt E-Ctrl-verslag, met verzonnen klantgegevens.
const TEXT = `Volgens de voorschriften van het AREI Boek 1 (KB van 08/09/2019) inzake de elektrische installaties op
Huishoudelijke installatie
Laadpaal
Adres Keuring
Teststraat 12
9660 Brakel
Keurder Test
16/12/2026
Ecofinity BV
Eigenaar
Voorbeeld Jan
Teststraat 12
9660 Brakel
Verslagnummer: ECTRL2026-00001
Conform
E-Ctrl vzw | Vredestraat 29b | 8790 Waregem
BTW | BE1008.517.611

-- 1 of 4 --

Verslagnummer: ECTRL2026-00001
datum: 12/06/2025
Pagina 2 van 8
Type controle: Laadpaal
EAN-code: 541448820000000005
Type van aardelektrode Aardingslus
GEGEVENS VAN DE LAADPAAL
Merk EASEE
Type CHARGE UP 22 kW
Serienummer ETEST123

-- 2 of 4 --

Verslagnummer: ECTRL2026-00001
Pagina 3 van 8
R De elektrische installatie voldoet aan de voorschriften van het Boek 1. Het volgend controlebezoek moet
worden uitgevoerd uiterlijk vóór 16/12/2051

-- 3 of 4 --



-- 4 of 4 --
`;
(async () => {
  // geldige test-EAN (controlecijfer berekenen)
  const base = '54144882000000000'; let s = 0; for (let i = 0; i < 17; i += 1) s += Number(base[i]) * (i % 2 ? 1 : 3);
  const ean = base + ((10 - (s % 10)) % 10);
  const text = TEXT.replace('541448820000000005', ean);
  const p = parseReport(text);
  assert.deepStrictEqual(p, { reportNumber: 'ECTRL2026-00001', inspectionDate: '2026-12-16', validUntil: '2051-12-16', result: 'conform', organism: 'E-Ctrl vzw', organismVat: '1008517611',
    owner: 'Voorbeeld Jan', address: 'Teststraat 12, 9660 Brakel', ean, eanOnReport: ean, eanInvalid: false, kind: 'laad', brand: 'EASEE', model: 'CHARGE UP 22 kW', serial: 'ETEST123', plateKw: 22, devices: [], inverterKva: null });
  // batterij, hybride omvormer en zonnepanelen
  const { parseDevices, inverterKva } = require('../src/inspections/reportParser');
  const bat = (n, sn, inv, kva, x = '') => `${n}\nMerk AlphaESS\nType SMILE-BAT\nSerienummer ${sn}\nVermogen (kWh) 9,3\nAantal ${x || 1}\nBatterij omvormer / Hybride omvormer\nMerk AlphaESS\nType SMILE-INV\nSerienummer ${inv}\nVermogen Smax (KVA) ${kva}\nAantal 1\n`;
  let dv = parseDevices(`GEGEVENS VAN DE THUISBATTERIJ\n${bat('Batterij', 'Bat 1 : ALP1 11\nBat 2 : ALP2 22', 'INV1', 5, 2)}Pagina 4 van 9\nSCHEMA’S, PLANNEN EN DOCUMENTEN\nMerk fout`);
  assert.strictEqual(dv.length, 2); assert.deepStrictEqual([dv[0].role, dv[0].serial, dv[0].kwh, dv[0].count, dv[1].serial, dv[1].kva], ['batterij', 'ALP111, ALP222', 9.3, 2, 'INV1', 5]); assert.strictEqual(inverterKva(dv), 5);
  dv = parseDevices(`GEGEVENS VAN DE THUISBATTERIJ\n${bat('Batterij 1', 'A 1', 'A1', '2.5')}${bat('Batterij 2', 'B1', 'B1', '2,5')}`); assert.strictEqual(dv.length, 4); assert.strictEqual(inverterKva(dv), 5, 'twee omvormers opgeteld');
  dv = parseDevices(`GEGEVENS VAN DE FOTOVOLTAISCHE INSTALLATIE\nPanelen ( Uitbreiding met 4 panelen )\nMerk Osda\nType N Pro\nVermogen (Wp) 470\nAantal 4\nTotaal vermogen (Wp) 1880\nPV omvormer ( bestaande )\nMerk X\nType Y\nSerienummer INV1\nVermogen Smax (KVA) 3.3\nAantal 1\nGEGEVENS VAN DE THUISBATTERIJ\n${bat('Batterij', 'A', 'INV1', '3.3')}`);
  assert.deepStrictEqual([dv[0].role, dv[0].wp, dv[0].count], ['panelen', 470, 4]); assert.strictEqual(inverterKva(dv), 3.3, 'zelfde omvormer één keer');
  assert.strictEqual(inverterKva([{ role: 'omvormer', kva: null }]), null); assert.deepStrictEqual(parseDevices(''), []);
  assert.strictEqual(parseReport(text.replace('voldoet aan', 'voldoet niet aan')).result, 'niet-conform', 'afkeuring nooit als conform');
  assert.strictEqual(parseReport(text.replace(ean, `${base}${(Number(ean[17]) + 1) % 10}`)).ean, null, 'foute EAN niet overnemen');
  assert.ok(parseReport(text.replace(ean, `${base}${(Number(ean[17]) + 1) % 10}`)).eanInvalid);
  assert.deepStrictEqual(schemaPages(text, p.reportNumber), [3]);
  assert.strictEqual(parseReport('').result, null);

  // project voorstellen
  const C = [{ projectId: 'a', customer: 'Jan en Mia Voorbeeld', title: 'Laadpunt', phase: '06b', day: '2026-12-18' }, { projectId: 'b', customer: 'Jan en Mia Voorbeeld', title: 'Uitbreiding zonnepanelen', phase: '04' }, { projectId: 'c', customer: 'Jan Anders', title: 'Laadpaal', phase: '06b' }];
  let m = matchProjects(p, C); assert.ok(m.sure); assert.strictEqual(m.candidates[0].projectId, 'a');
  m = matchProjects(p, [C[2]]); assert.ok(!m.sure, 'enkel voornaam: niet zeker');
  m = matchProjects(p, [C[0], { ...C[0], projectId: 'a2' }]); assert.ok(!m.sure, 'twee gelijke: zelf kiezen');

  // bladen splitsen
  const doc = await PDFDocument.create(); for (let i = 0; i < 4; i += 1) doc.addPage([200 + i, 300]);
  const buffer = Buffer.from(await doc.save());
  const cut = await PDFDocument.load(await extractPages(buffer, [3])); assert.strictEqual(cut.getPageCount(), 1); assert.strictEqual(cut.getPage(0).getWidth(), 203);
  await pdfText(buffer); assert.ok(buffer.length > 100 && buffer.subarray(0, 5).toString() === '%PDF-', 'buffer blijft bruikbaar na het lezen');

  // service: bewaren, dubbel weigeren, Fluvius, mail
  const rows = []; const q = [];
  const pool = { async query(sql, v = []) {
    q.push(sql);
    if (/UNION ALL/.test(sql)) return { rows: C.map((c) => ({ project_id: c.projectId, title: c.title, customer: c.customer, phase: c.phase, day: c.day })) };
    if (/WHERE report_number = \$1/.test(sql)) return { rows: rows.filter((r) => r.report_number === v[0]) };
    if (/INSERT INTO inspection_reports/.test(sql)) {
      const cols = /\(([\s\S]*?)\)\s*VALUES/.exec(sql)[1].split(',').map((c) => c.trim()); assert.strictEqual(cols.length, v.length);
      rows.push(Object.fromEntries([['id', 1], ['customer_tl_id', 'K1'], ['customer_tl_type', 'contact'], ['created_at', new Date()], ...cols.map((c, i) => [c, v[i]])])); return { rows: [{ id: 1 }] };
    }
    if (/UPDATE inspection_reports SET fluvius_status/.test(sql)) { Object.assign(rows[0], { fluvius_status: v[1], fluvius_ref: v[2] }); return { rows: [] }; }
    if (/UPDATE inspection_reports SET/.test(sql)) { [...sql.matchAll(/(\w+) = \$(\d+)/g)].filter((x) => x[1] !== 'id').forEach((x) => { rows[0][x[1]] = v[x[2] - 1]; }); return { rows: [] }; }
    if (/UPDATE inspection_requests/.test(sql)) return { rows: [] };
    if (/FROM inspection_reports/.test(sql)) return { rows };
    if (/SELECT deal_id FROM projects/.test(sql)) return { rows: [{ deal_id: 'D1' }] };
    throw new Error(`onverwachte query: ${sql}`);
  } };
  const uploads = []; const notes = []; const tl = { rrn: null, ean: null }; const inspected = [];
  const documents = { configured: true, drive: async () => ({ driveId: 'd' }), getSettings: async () => ({ subfolders: ['04 Keuring & AREI'] }), ensureProjectFolder: async (id) => ({ id: `map-${id}` }),
    _ensureChild: async (d, parent, name) => ({ id: `${parent}/${name}` }), upload: async (folder, name, buf) => { uploads.push([folder, name, buf.length]); return { id: `i${uploads.length}`, name, webUrl: 'https://x' }; },
    downloadUrl: async () => ({ url: 'https://dl' }), readFile: async () => buffer };
  const svc = new InspectionReportService({ pool, documents, notes: { addDealNote: async (d, t) => notes.push(t) }, readPdf: async () => text,
    client: {}, inspections: { missing: async () => ({ rrn: !tl.rrn }), checkKnown: async () => {}, ensureInspected: async (id, d) => inspected.push([id, d]), readCustomer: async () => tl, writeEan: async (t, id, e) => { tl.ean = e; }, askLink: async () => 'https://c/keuring/tok' } });
  await assert.rejects(() => svc.read(Buffer.from('geen pdf'.repeat(30))), (e) => e.status === 400);
  const rd = await svc.read(buffer); assert.strictEqual(rd.suggested, 'a'); assert.strictEqual(uploads.length, 0, 'inlezen bewaart niets');
  await assert.rejects(() => svc.mailExtra('a'), (e) => e.status === 409, 'geen verslag, geen mail');
  await assert.rejects(() => svc.save('onbekend', buffer), (e) => e.status === 404);
  const out = await svc.save('a', buffer, { author: 'Test' });
  assert.deepStrictEqual(uploads.map((u) => u[1]), ['Keuringsverslag 2026-12-16 ECTRL2026-00001.pdf', 'Eendraadschema 2026-12-16 ECTRL2026-00001.pdf']);
  assert.ok(uploads[0][0].endsWith('04 Keuring & AREI')); assert.strictEqual(tl.ean, ean, 'EAN ontbrak in Teamleader: ingevuld'); assert.strictEqual(out.report.eanCheck, 'ok'); assert.deepStrictEqual(inspected, [['a', '2026-12-16']]); assert.strictEqual(out.report.fluvius, 'todo'); assert.strictEqual(out.report.commissioningDate, '2026-12-16', 'indienstname = keuringsdag');
  assert.strictEqual(out.report.powerKva, 22, 'laadpunt: vermogen van het toestel');
  await assert.rejects(() => svc.save('a', buffer), (e) => e.status === 409, 'zelfde verslag niet dubbel');
  assert.strictEqual((await svc.update(1, { powerKva: '3,7' })).powerKva, 3.7);
  await assert.rejects(() => svc.update(1, { ean: '123' }), (e) => e.status === 400);
  // andere EAN in Teamleader: nooit stil overschrijven
  tl.ean = '541448899999999999'; await svc.checkEan(1);
  assert.strictEqual(tl.ean, '541448899999999999'); assert.strictEqual((await svc.get(1)).eanCheck, 'diff'); assert.strictEqual((await svc.get(1)).eanTl, tl.ean);
  await assert.rejects(() => svc.resolveEan(1, 'teamleader'), (e) => e.status === 409, 'ongeldige EAN uit Teamleader niet overnemen');
  assert.strictEqual((await svc.resolveEan(1, 'verslag')).eanCheck, 'ok'); assert.strictEqual(tl.ean, ean);
  // rijksregisternummer: ontbreekt → vragen; gekend → niets te vragen
  await assert.rejects(() => svc.customerNumber(1), (e) => e.status === 404);
  assert.strictEqual((await svc.askExtra('a')).keuringslink, 'https://c/keuring/tok');
  tl.rrn = 'nog vragen'; q.length = 0;
  await assert.rejects(() => svc.customerNumber(1), (e) => e.status === 404 && /"nog vragen"/.test(e.message), 'tekst is geen nummer');
  assert.ok(q.some((s) => /SET rrn_ok = FALSE/.test(s)), 'niet langer als gekend tonen');
  tl.rrn = '85.07.30-033.29'; await assert.rejects(() => svc.customerNumber(1), (e) => e.status === 409 && /controlegetal/.test(e.message) && !/033/.test(e.message), 'tikfout herkennen, nummer niet tonen');
  tl.rrn = '85.07.30-033.28 / 85.07.30-033.28'; assert.strictEqual((await svc.customerNumber(1)).value, tl.rrn, 'twee nummers niet aan elkaar plakken');
  const { hasRrn } = require('../src/inspections/inspectionService');
  assert.deepStrictEqual([null, '', 'x', 'zie dossier 2026', '85.07.30-033.29', '85073003328', '85.07.30-033.28'].map(hasRrn), [false, false, false, false, false, true, true]);
  tl.rrn = '85.07.30-033.28'; assert.strictEqual((await svc.customerNumber(1)).value, '85073003328');
  await assert.rejects(() => svc.askExtra('a'), (e) => e.status === 409);
  assert.strictEqual((await svc.mailExtra('a')).fluviuszin, '');
  assert.strictEqual((await svc.setFluvius(1, { status: 'done', ref: 'F1' }, 'Test')).fluvius, 'done');
  assert.ok(/aangemeld/.test((await svc.mailExtra('a')).fluviuszin));
  assert.strictEqual((await svc.mailAttachments('a'))[0].contentBytes, buffer.toString('base64'));
  rows[0].result = 'niet-conform';
  await assert.rejects(() => svc.mailAttachments('a'), (e) => e.status === 409, 'afgekeurd: geen "goedgekeurd"-mail');
  await assert.rejects(() => svc.setFluvius(1, { status: 'done' }), (e) => e.status === 409);
  assert.ok(!JSON.stringify(rows).includes('85073003328') && !JSON.stringify(rows).includes('85.07.30'), 'rijksregisternummer niet bij het verslag bewaard');

  // rijksregisternummer uit een antwoord
  const { findRrn, redactRrn, RrnMailHandler } = require('../src/inspections/rrnMail');
  for (const t of ['85.07.30-033.28', '85073003328', 'nr: 85 07 30 033 28.', 'RRN 850730-033-28 mvg']) assert.deepStrictEqual(findRrn(t).valid, ['85.07.30-033.28'], t);
  assert.deepStrictEqual(findRrn('Bel mij op +32470123456 of 0470/12.34.56, factuur 541448820062726465'), { valid: [], invalid: false });
  assert.deepStrictEqual(findRrn('85.07.30-033.29'), { valid: [], invalid: true });
  assert.strictEqual(redactRrn('mijn nummer is 85.07.30-033.28, groeten'), 'mijn nummer is [rijksregisternummer], groeten');
  const upd = []; let pend = [{ project_id: 'a', customer_tl_id: 'K1', to_email: 'jan@x.be', need_rrn: true, need_ean: true }]; let pushes = 0;
  const h = new RrnMailHandler({ inspections: { pushToTeamleader: async () => { pushes += 1; } }, pool: { query: async (sql, v) => {
    if (/FROM inspection_requests q JOIN/.test(sql)) return { rows: pend };
    if (/SELECT 1 FROM mail_followup_seen/.test(sql)) return { rows: [] };
    upd.push([sql, v]); return { rows: [] }; } } });
  assert.strictEqual(await h.handle({ address: 'iemand@y.be', key: '1', getText: () => { throw new Error('niet lezen'); } }), null, 'onbekende afzender: mail niet openen');
  assert.deepStrictEqual((await h.handle({ address: 'jan@x.be', key: '1', getText: async () => 'Hier: 85.07.30-033.28' })).saved, ['a']); assert.strictEqual(pushes, 1);
  pend = [...pend, { project_id: 'b', customer_tl_id: 'K2', to_email: 'jan@x.be', need_rrn: true, need_ean: true }];
  assert.ok((await h.handle({ address: 'jan@x.be', key: '2', getText: async () => '85.07.30-033.28' })).review, 'zelfde adres bij twee klanten: nakijken'); assert.strictEqual(pushes, 1);
  assert.ok(!upd.filter((x) => /rrn_issue = \$2/.test(x[0])).some((x) => /033/.test(JSON.stringify(x[1]))), 'nummer niet in de melding');

  // EAN in een antwoord; iets anders antwoorden stelt de herinnering uit
  pend = [{ ...pend[0], need_rrn: false }]; upd.length = 0;
  assert.deepStrictEqual((await h.handle({ address: 'jan@x.be', key: '3', getText: async () => `Mijn EAN: ${ean.slice(0, 6)} ${ean.slice(6)}` })).saved, ['a']); assert.ok(upd.some(([x, v]) => /ean_pending = \$2/.test(x) && v[1] === ean)); assert.ok(!upd.some(([x]) => /SET rrn/.test(x)));
  upd.length = 0; assert.strictEqual(await h.handle({ address: 'jan@x.be', key: '4', at: '2026-12-20T10:00:00Z', getText: async () => 'Waar vind ik dat?' }), null); assert.ok(/data_reply_at/.test(upd[0][0]) && upd.length === 1);

  // automatische herinnering
  const { DataReminders, mailTime, reminderText } = require('../src/inspections/dataReminders');
  assert.ok(mailTime(new Date('2026-12-28T09:00:00Z'))); assert.ok(!mailTime(new Date('2026-12-25T10:00:00Z')), 'feestdag'); assert.ok(!mailTime(new Date('2026-12-27T10:00:00Z')), 'zondag'); assert.ok(!mailTime(new Date('2026-12-28T07:30:00Z')), 'voor 9 u');
  assert.ok(/EAN-code/.test(reminderText({ stage: 'voor', status: 'confirmed', day: '2027-01-08', need: { ean: true } }).ontbrekend)); assert.ok(/8 januari 2027/.test(reminderText({ stage: 'voor', status: 'sent', day: '2027-01-08', need: { ean: true } }).herinneringszin));
  const nowR = new Date('2026-12-28T10:00:00Z'); const ago = (d) => new Date(nowR.getTime() - d * 864e5);
  const R0 = { project_id: 'r', status: 'confirmed', project_title: 'PV', day: '2027-01-08', customer_tl_id: 'K1', customer_tl_type: 'contact', asked_at: ago(5), tried_at: null, data_reply_at: null, reminders: 0, to_register: false };
  const remind = async (list, { missing = { rrn: true, ean: true }, days = 4, enabled = true } = {}) => { const mails = [];
    const d = new DataReminders({ pool: { query: async () => ({ rows: list.map((x) => ({ ...R0, ...x })) }) }, inspections: { days: { defaults: async () => ({ reminderDays: days }) }, _missingChecked: async () => missing, askLink: async () => 'https://c/keuring/tok' },
      mailService: { configured: true, preview: async (id, code, t, x) => ({ applicable: true, enabled, to: ['k@example.com'], subject: 's', body: x.ontbrekend, missing: [] }), send: async (id, m2) => mails.push([id, m2.phaseCode, m2.body]) } });
    await d.run(nowR); return mails; };
  assert.strictEqual((await remind([{}])).length, 1); assert.strictEqual((await remind([{ asked_at: ago(3) }])).length, 0, 'nog geen 4 dagen');
  assert.strictEqual((await remind([{ data_reply_at: ago(1) }])).length, 0, 'klant antwoordde pas'); assert.strictEqual((await remind([{ tried_at: ago(0) }])).length, 0, 'mislukt: niet elke 5 minuten opnieuw');
  assert.strictEqual((await remind([{ reminders: 2, asked_at: ago(20) }])).length, 0, 'hoogstens 2'); assert.strictEqual((await remind([{}], { days: 0 })).length, 0, 'uit'); assert.strictEqual((await remind([{}], { enabled: false })).length, 0, 'mail staat uit');
  assert.strictEqual((await remind([{}], { missing: null })).length, 0, 'Teamleader onbereikbaar: niets sturen'); assert.strictEqual((await remind([{}], { missing: { rrn: false, ean: false } })).length, 0, 'intussen gekend');
  assert.strictEqual((await remind([{}, { project_id: 'r2' }])).length, 1, 'één mail per klant'); assert.strictEqual((await remind([{}, { project_id: 'r2', asked_at: ago(1) }])).length, 0);
  const na = await remind([{ to_register: true }]); assert.ok(/rijksregister/.test(na[0][2]) && !/EAN/.test(na[0][2]), 'na de keuring enkel het rijksregisternummer');
  assert.strictEqual((await remind([{ customer_tl_type: 'company' }], { missing: { rrn: true, ean: false } })).length, 0, 'bedrijf: geen rijksregisternummer');

  // zelf gekozen klant blijft onthouden en gaat voor op het voorstel
  const wCh = new InspectionReportService({ pool: {} }); const baseM = { suggested: 'a', candidates: [{ projectId: 'a', likely: true }] }; const allCh = [{ projectId: 'b', customer: 'Karel', title: 'Batterij', closed: true }];
  assert.strictEqual(wCh._withChoice(baseM, null, allCh), baseM); assert.strictEqual(wCh._withChoice(baseM, { projectId: 'weg' }, allCh), baseM, 'project bestaat niet meer');
  assert.deepStrictEqual(wCh._withChoice(baseM, { projectId: 'b' }, allCh), { suggested: 'b', candidates: [{ projectId: 'b', title: 'Batterij (afgesloten)', customer: 'Karel', likely: true }, baseM.candidates[0]] });
  assert.strictEqual(wCh._withChoice(baseM, { projectId: 'contact:K1', customer: 'Karel', title: '' }, allCh).candidates[0].title, 'zonder project');

  // bevestigingsmail van Fluvius
  const { parseFluviusMail } = require('../src/inspections/fluviusMail');
  const fl = `<div><p><b>Installatieadres:</b> TESTSTRAAT 12, 9660 BRAKEL</p><p><b>Installatienummer:</b> L01234567</p><p><b>Installatietype:</b> Laadpaal</p><p><b>Aanvraagnummer:</b> 2001234567</p><p><b>EAN-code:</b> ${ean}</p><p><b>Betreft:</b> Aanmelding</p></div><p>We hebben je aanvraag succesvol verwerkt.</p>`;
  const want = { installation: 'L01234567', request: '2001234567', ean, type: 'Laadpaal', kind: 'laad', subject: 'Aanmelding', ok: true };
  assert.deepStrictEqual(parseFluviusMail(fl), want); assert.deepStrictEqual(parseFluviusMail(fl.replace(/<\/p>/g, '\n').replace(/<[^>]+>/g, '')), want, 'ook als gewone tekst');
  assert.strictEqual(parseFluviusMail(fl.replace('succesvol verwerkt', 'ontvangen maar er ontbreekt iets')).ok, false); assert.strictEqual(parseFluviusMail('Je meterstand'), null);

  // verwerkte mails verplaatsen
  const { ReportMailbox } = require('../src/inspections/reportMailbox');
  let states = ['done', 'new']; let deny = false; const calls = [];
  const mbx = new ReportMailbox({ mailbox: 'kantoor@example.com', graph: async () => ({}), pool: { query: async () => ({ rows: states.map((state) => ({ state, nr: 'V1' })) }) },
    request: async (method, url, b) => { if (deny && method === 'POST') throw Object.assign(new Error('Access is denied'), { status: 403 }); calls.push([method, url.split('/').pop(), b]); return method === 'GET' ? { value: [] } : { id: 'DONE' }; } });
  assert.strictEqual(await mbx.moveIfDone('k', 'm1'), false, 'nog een verslag te verwerken in dezelfde mail: laten staan');
  states = ['ignored']; assert.strictEqual(await mbx.moveIfDone('k', 'm1'), false, 'genegeerd: laten staan'); assert.strictEqual(calls.length, 0);
  states = ['done', 'ignored']; assert.strictEqual(await mbx.moveIfDone('k', 'm1'), true);
  assert.deepStrictEqual(calls.slice(1).map((c) => [c[1], c[2]]), [['childFolders', { displayName: 'Verwerkte keuringen' }], ['move', { destinationId: 'DONE' }]]);
  // enkel volledig afgewerkte verslagen; te vroeg verplaatst = één keer terug
  mbx.finished = async (nrs) => { assert.deepStrictEqual(nrs, ['V1']); return false; }; const nCalls = calls.length;
  assert.strictEqual(await mbx.moveIfDone('k', 'm1'), false, 'bewaard maar nog niet afgewerkt: laten staan'); assert.strictEqual(calls.length, nCalls);
  const back = []; const bb = new ReportMailbox({ mailbox: 'kantoor@example.com', pool: { query: async (x, v) => { if (/^SELECT/.test(x)) return { rows: [{ message_key: '<a>', nrs: ['V1'] }, { message_key: '<b>', nrs: ['V2'] }] }; back.push(v); return { rows: [] }; } },
    graph: async () => ({ value: [{ id: 'a1', internetMessageId: '<a>' }, { id: 'b1', internetMessageId: '<b>' }, { id: 'c1', internetMessageId: '<c>' }] }), request: async (m2, u, b) => (m2 === 'GET' ? { value: [{ id: 'D', displayName: 'Verwerkte keuringen' }] } : (back.push([u.split('/').slice(-2)[0], b.destinationId]), { id: 'a2' })) });
  bb.finished = async (nrs) => nrs[0] === 'V2'; assert.strictEqual(await bb._bringBack('IN', []), 1); assert.deepStrictEqual(back, [['a1', 'IN'], ['<a>', 'a2']]);
  const fin = new InspectionReportService({ pool: { query: async () => ({ rows: finRows }) } }); let finRows = [];
  const FR = { id: 1, project_id: 'p', report_number: 'V1', kind: 'bat', result: 'conform', fluvius_status: 'done', mailed_at: '2026-12-25' };
  for (const [ch, ok] of [[{}, true], [{ fluvius_status: 'todo' }, false], [{ fluvius_status: 'nvt' }, true], [{ mailed_at: null }, false], [{ ean_asked_at: '2026-12-25', ean_check: 'afwijkend' }, false], [{ project_id: 'los-1', invoice_state: null }, false]]) { finRows = [{ ...FR, ...ch }]; assert.strictEqual(await fin._finished(['V1']), ok, JSON.stringify(ch)); }
  finRows = []; assert.strictEqual(await fin._finished(['V1']), false, 'geen verslag gevonden'); mbx.finished = null;
  deny = true; assert.strictEqual(await mbx.moveIfDone('k', 'm2'), false); assert.ok(/Mail\.ReadWrite/.test(mbx.moveError), 'geen recht: duidelijke melding, geen fout');

  // zoeken op klantnaam + bewaren bij een klant zonder project
  const { searchProjects } = require('../src/inspections/reportParser');
  const P = [{ projectId: 'x', customer: 'Tom Van der Aa', title: 'Batterij', closed: true }, { projectId: 'y', customer: 'Tom Van der Aa', title: 'Laadpunt', closed: false }, { projectId: 'z', customer: 'Tomas Peeters', title: 'PV', closed: false }];
  assert.deepStrictEqual(searchProjects('van der aa tom', P).map((c) => c.projectId), ['y', 'x'], 'volgorde van de naam maakt niet uit; lopend eerst'); assert.deepStrictEqual(searchProjects('de', P), []);
  assert.strictEqual(parseReport('Eigenaar\nPropriétaire:\nx').owner, null);
  // voornaam fout op het verslag: projecten met dezelfde achternaam tonen, niet iedereen met die voornaam
  const F = [{ projectId: 'j', customer: 'Jolan De Vlaming', title: 'Zonnepanelen', closed: true }, { projectId: 'o', customer: 'Johan Peeters', title: 'Zonnepanelen', closed: false }];
  const fam = new InspectionReportService({ documents, pool: {} }); fam._candidates = async () => F;
  const fm = fam._match({ owner: 'De Vlaming Johan', kind: 'pv' }, F); assert.strictEqual(fm.suggested, null, 'niet zelf kiezen'); assert.deepStrictEqual(fm.candidates.filter((c) => c.likely).map((c) => c.projectId), ['j']); assert.strictEqual(fm.candidates[0].projectId, 'j');
  assert.deepStrictEqual(fam._match({ owner: 'Onbekend Johan', kind: 'pv' }, F).candidates.filter((c) => c.likely).map((c) => c.projectId), ['o']);
  const fs2 = await fam.search('De Vlaming Johan'); assert.ok(fs2.near); assert.deepStrictEqual(fs2.projects.map((c) => c.projectId), ['j']); assert.ok(!(await fam.search('De Vlaming Jolan')).near);
  const mk = []; const del = [];
  const los = new InspectionReportService({ documents, readPdf: async () => text, inspections: { createInspected: async (o) => { mk.push(o); return 'los-1'; } }, pool: { query: async (sql) => { if (/^DELETE/.test(sql)) del.push(sql); return { rows: [] }; } } });
  los._save = async () => { throw new Error('SharePoint weg'); };
  await assert.rejects(() => los.save('company:abc-1', buffer, { author: 'T' }), /SharePoint/); assert.strictEqual(del.length, 1, 'losse keuring opgeruimd als bewaren mislukt');
  assert.deepStrictEqual(mk, [{ type: 'company', id: 'abc-1', day: '2026-12-16', description: 'Laadpaal', author: 'T' }]);

  // keurder om een verbeterd verslag vragen
  const mailRow = { id: 5, message_key: '<abc@keurder>', from_address: 'keurder@example.com', subject: 'FW: Verslag bat', attachment_name: 'v.pdf', received_at: '2026-11-21T09:00:00Z', parsed: { ...p, ean: null, eanOnReport: '541448800000000001', eanInvalid: true } };
  const out2 = []; const upd2 = [];
  const fx = new InspectionReportService({ documents, client: {}, inspections: { readCustomer: async () => ({ ean, name: 'Jan Voorbeeld' }) }, mailbox: { mailbox: 'kantoor@example.com', row: async () => mailRow },
    compose: async (b) => ({ html: T.toHtml(b), attachments: [] }), mailer: { configured: true, send: async (m2) => out2.push(m2) }, pool: { query: async (sql) => { upd2.push(sql); return { rows: /GROUP BY 1/.test(sql) ? [{ from_address: 'admin@keurder.example' }] : [] }; } } });
  let cp = await fx.correctionPreview(5, 'contact:K1');
  assert.deepStrictEqual(cp.to, ['keurder@example.com']); assert.strictEqual(cp.subject, 'RE: Verslag bat'); assert.ok(cp.body.includes(ean) && cp.body.includes('541448800000000001') && cp.body.includes('ECTRL2026-00001')); assert.strictEqual(cp.note, null);
  cp = await fx.correctionPreview(5, null); assert.ok(!cp.body.includes(ean) && /Kies eerst de klant/.test(cp.note), 'zonder klant geen EAN verzinnen');
  await fx.sendCorrection(5, { to: 'keurder@example.com', subject: 'RE: x', body: cp.body }, 'T');
  assert.strictEqual(out2[0].inReplyTo, '<abc@keurder>'); assert.strictEqual(out2[0].replyTo, 'kantoor@example.com'); assert.ok(upd2.some((x) => /ean_asked_at = now\(\)/.test(x)));
  mailRow.from_address = 'iemand@ecofinity.eu'; assert.deepStrictEqual((await fx.correctionPreview(5, null)).to, ['admin@keurder.example'], 'doorgestuurd: niet naar onszelf');
  // foute naam: juiste naam uit Teamleader; zonder klant niet te versturen tot de naam ingevuld is
  mailRow.parsed = { ...p, owner: 'Piet Fout' }; cp = await fx.correctionPreview(5, 'contact:K1');
  assert.deepStrictEqual(cp.reasons, ['naam']); assert.ok(cp.body.includes('"Piet Fout"') && cp.body.includes('**Jan Voorbeeld**') && !/EAN/.test(cp.body));
  cp = await fx.correctionPreview(5, 'contact:K1', ['ean', 'naam', 'x']); assert.deepStrictEqual(cp.reasons, ['naam', 'ean']); assert.ok(/EAN-code/.test(cp.body) && cp.body.includes('Jan Voorbeeld'));
  cp = await fx.correctionPreview(5, null); assert.ok(cp.body.includes('[naam invullen]') && /Kies eerst de klant/.test(cp.note));
  const n2 = out2.length; await assert.rejects(() => fx.sendCorrection(5, { to: 'keurder@example.com', subject: 'RE: x', body: cp.body }), (e) => e.status === 400); assert.strictEqual(out2.length, n2);

  // rijksregisternummer gekend? enkel ja/nee, op de achtergrond nagekeken
  const nk = new InspectionReportService({ pool: { query: async () => ({ rows: [] }) }, inspections: { readCustomer: async (t, id) => { if (id === 'weg') throw new Error('TL'); return { rrn: id === 'K1' ? '85.07.30-033.28' : id === 'K2' ? 'x' : null, vat: t === 'company' ? 'BE1' : null }; } } });
  const nt = ['contact:K1', 'contact:K2', 'company:B1', 'contact:weg'];
  assert.deepStrictEqual(nk.numbersKnown(nt), { known: {}, companies: [], pending: true }); await nk._nrBusy;
  assert.deepStrictEqual(nk.numbersKnown(nt), { known: { 'contact:K1': true, 'contact:K2': false, 'company:B1': true, 'contact:weg': null }, companies: ['company:B1'], pending: false });

  // serienummers: lengte en opbouw per merk
  const { checkSerials } = require('../src/inspections/reportParser');
  const inv = (serial, brand = 'AlphaESS', x = {}) => ({ devices: [{ role: 'omvormer', brand, model: 'M', serial, count: 1, ...x }] });
  assert.ok(checkSerials(inv('ALD012345678901')).ok); assert.ok(checkSerials(inv('ALD012345678901', 'Alpha ESS')).ok);
  assert.ok(/telt 14 tekens in plaats van 15/.test(checkSerials(inv('ALD01234567890')).issues[0].text));
  assert.ok(/opbouw/.test(checkSerials(inv('ALDO12345678901')).issues[0].text), 'letter O in plaats van nul');
  assert.deepStrictEqual(checkSerials(inv('XYZ1', 'Onbekend')), { ok: false, issues: [] }, 'onbekend merk: geen oordeel');
  assert.ok(/ontbreekt/.test(checkSerials(inv(null)).issues[0].text));
  assert.ok(/1 serienummer\(s\) voor 2/.test(checkSerials({ devices: [{ role: 'batterij', brand: 'AlphaESS', serial: 'ALP01234567890123', count: 2 }] }).issues[0].text));
  assert.ok(checkSerials({ kind: 'laad', brand: 'EASEE', serial: 'EUAB12CD' }).ok); assert.strictEqual(checkSerials({ kind: 'laad', brand: 'EASEE', serial: 'EUAB12C' }).issues.length, 1);
  assert.deepStrictEqual(InspectionReportService.askReasons({ ean, ...inv('ALD0123') }, ean), ['serienr']);
  mailRow.parsed = { ...p, ...inv('ALD01234567890') }; cp = await fx.correctionPreview(5, 'contact:K1'); assert.ok(cp.reasons.includes('serienr') && cp.body.includes('ALD01234567890') && cp.body.includes('[serienummer invullen]'));
  await assert.rejects(() => fx.sendCorrection(5, { to: 'keurder@example.com', subject: 'RE: x', body: cp.body }), (e) => e.status === 400);

  // eerder bewaarde verslagen: toestellen alsnog uitlezen, zelf ingevuld vermogen blijft
  const fd = []; const vul2 = new InspectionReportService({ documents: { configured: true, readFile: async (id) => { if (id === 'stuk') throw new Error('weg'); return buffer; } }, readPdf: async () => `GEGEVENS VAN DE THUISBATTERIJ\n${bat('Batterij', 'A', 'I1', 5)}`,
    pool: { query: async (sql, v) => { if (/^SELECT/.test(sql)) return { rows: [{ id: 9, item_id: 'stuk', kind: 'bat' }, { id: 8, item_id: 'x', kind: 'bat' }] }; fd.push([sql, v]); return { rows: [] }; } } });
  assert.strictEqual(await vul2.fillDevices(), 1); assert.ok(/COALESCE\(power_kva, \$3\)/.test(fd[0][0])); assert.strictEqual(fd[0][1][2], 5); assert.strictEqual(JSON.parse(fd[0][1][1]).length, 2);

  // enkel mailen: bewaard, maar niet aan te melden
  rows.length = 0; const only = await svc.save('a', buffer, { noFluvius: true });
  assert.strictEqual(only.report.fluvius, 'nvt'); assert.deepStrictEqual((await svc.mailExtra('a')).attachmentNames, [only.report.fileName]); assert.strictEqual((await svc.mailExtra('a')).fluviuszin, '', 'niet beweren dat er aangemeld is');

  // klant op adres voorstellen
  const { sameAddress } = require('../src/inspections/reportParser');
  assert.ok(sameAddress('Luchthavenlaan 1, 9051 Sint-Denijs-Westrem', 'Luchthavenlaan 1, 9051 Gent Sint-Denijs-Westrem')); assert.ok(sameAddress('Kerkstraat 57 A, 9270 Laarne', 'Kerkstraat 57a, 9270 Laarne'));
  assert.ok(!sameAddress('Kerkstraat 57 A, 9270 Laarne', 'Kerkstraat 57, 9270 Laarne')); assert.ok(!sameAddress('Kerkstraat 5, 9270 Laarne', 'Kerkstraat 5, 9000 Gent')); assert.ok(!sameAddress('', ''));
  const cust = { type: 'contact', id: 'K7', name: 'Piet Test' };
  const wc = (kind, own) => svc._withCustomer({ suggested: null, candidates: [] }, cust, { kind }, own).suggested;
  assert.strictEqual(wc(null, []), 'contact:K7'); assert.strictEqual(wc(null, [{ projectId: 'c1', customer: 'Piet Test', title: 'Zonnepanelen', closed: true }]), null, 'klant heeft al een project: zelf kiezen');
  assert.strictEqual(wc('bat', [{ projectId: 'c9', customer: 'Piet Test', title: 'Battterijsysteem', closed: true }]), 'c9', 'tikfout in de projecttitel');
  assert.strictEqual(wc('pv', [{ projectId: 'c1', customer: 'Piet Test', title: 'Zonnepanelen', closed: true }]), 'c1'); assert.strictEqual(wc(null, [{ projectId: 'c1', customerTlId: 'K7', customer: 'x', title: 'Elektriciteit', closed: false }]), null, 'lopend project: zelf kiezen');

  // mailtekst + knoppen
  assert.deepStrictEqual(T.missingFields(T.render(T.DEFAULT_TEMPLATES.kr.body, { aanspreking: 'Beste Jan', projecttype: 'x', keuringslink: 'https://c/k' })), []);
  const vars = { aanspreking: 'Beste Jan', projecttype: 'Laadpunt', keuringsdatum: '16 december 2026', reviewlink: 'https://g.page/r/x_y/review', fluviuszin: '' };
  const body = T.render(T.DEFAULT_TEMPLATES.kv.body, vars); assert.deepStrictEqual(T.missingFields(body), []);
  assert.deepStrictEqual(T.missingFields(T.render('{reviewlink}', {})), ['reviewlink']);
  assert.ok(/voor elke 5-sterrenreview schenken we €10 aan Hachiko/.test(body));
  const html = T.toHtml(body);
  assert.ok(/<a href="https:\/\/g\.page\/r\/x_y\/review" style="display:inline-block[^>]*>Schrijf een review<\/a>/.test(html)); assert.ok(/<a href="https:\/\/www\.hachiko\.org\/" style="color/.test(html));
  assert.strictEqual(T.toHtml('zie https://a.be/x?b=1&c=2 ok').match(/<a /g).length, 1);
  assert.ok(!/<a /.test(T.toHtml('[x](javascript:alert(1))')));
  // bijlage gaat mee met de handtekening
  const sent = []; const ms = new CustomerMailService({ pool: { query: async () => ({ rows: [] }) }, projectsRepo: { getProjectRow: async () => ({ deal_id: 'D1' }) }, mailer: { configured: true, send: async (x) => sent.push(x) } });
  await ms.send('a', { phaseCode: 'kv', to: 'a@b.be', subject: 'x', body: 'y', attachments: [{ name: 'v.pdf' }] });
  assert.strictEqual(sent[0].attachments.length, 2); assert.ok(sent[0].html);
  console.log('INSPECTION REPORTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
