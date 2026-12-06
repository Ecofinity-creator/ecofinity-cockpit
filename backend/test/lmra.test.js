const assert = require('assert');
const { LmraService, DEFAULT_CHECKLIST, evaluate, suggestedBlocks, buildPdf } = require('../src/safety/lmraService');

const CL = DEFAULT_CHECKLIST;
assert.strictEqual(CL.questions.length, 36);
assert.deepStrictEqual(suggestedBlocks(CL, ['pv', 'bat']), ['algemeen', 'pv', 'elek']);
assert.deepStrictEqual(suggestedBlocks(CL, ['overig']), ['algemeen']);

const allYes = (blocks) => Object.fromEntries(CL.questions.filter((x) => blocks.includes(x.block)).map((x) => [x.id, { answer: 'ja' }]));
assert.strictEqual(evaluate(CL, ['algemeen'], allYes(['algemeen'])).result, 'ok');
// Maatregel-vraag op Nee: maatregel verplicht -> measures
assert.throws(() => evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A3: { answer: 'nee' } }), /maatregel/);
assert.strictEqual(evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A3: { answer: 'nee', measure: 'klant gebeld' } }).result, 'measures');
// STOP-vraag op Nee: niet opgelost -> stop; opgelost met maatregel -> measures
assert.strictEqual(evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A8: { answer: 'nee' } }).result, 'stop');
assert.strictEqual(evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A8: { answer: 'nee', resolved: true, measure: 'binnenwerk eerst' } }).result, 'measures');
assert.throws(() => evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A8: { answer: 'nee', resolved: true } }), /maatregel/);
// onbeantwoord
assert.throws(() => evaluate(CL, ['algemeen', 'pv'], allYes(['algemeen'])), /P1 is nog niet beantwoord/);

// kleine geldige PNG (1x1)
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
  const pdf = await buildPdf({ customer: 'Jan Peeters', project_title: 'Zonnepanelen', performed_at: new Date(), created_by: 'Tom', team: [{ name: 'Tom' }], result: 'measures', blocks: ['algemeen'],
    answers: evaluate(CL, ['algemeen'], { ...allYes(['algemeen']), A3: { answer: 'nee', measure: 'klant gebeld' } }).rows, signatures: [{ name: 'Tom', png: PNG, at: new Date() }] },
  { checklist: CL, photos: [{ buffer: Buffer.from(PNG.split(',')[1], 'base64'), caption: 'A3: zone' }] });
  assert.ok(pdf.slice(0, 5).toString() === '%PDF-' && pdf.length > 1000);

  // create + finish met nep-database, SharePoint en Teamleader
  const rows = [];
  const pool = {
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: [] };
      if (/SELECT \* FROM site_assessments WHERE client_id/.test(sql)) return { rows: rows.filter((r) => r.client_id === p[0]) };
      if (/FROM projects p JOIN deals d/.test(sql)) return { rows: p[0] === 'p1' ? [{ project_id: 'p1', project_title: 'Zonnepanelen 10 st', deal_id: 'd1', customer: 'Jan Peeters', deal_title: 'PV' }] : [] };
      if (/INSERT INTO site_assessments/.test(sql)) {
        const r = { id: rows.length + 1, client_id: p[0], project_id: p[1], deal_id: p[2], customer: p[3], project_title: p[4], checklist_version: p[5], blocks: JSON.parse(p[6]), answers: JSON.parse(p[7]), result: p[8], team: JSON.parse(p[9]), signatures: JSON.parse(p[10]), created_by: p[11], performed_at: p[12] };
        rows.push(r); return { rows: [r] };
      }
      if (/SELECT \* FROM site_assessments WHERE id/.test(sql)) return { rows: rows.filter((r) => r.id === p[0]) };
      if (/SELECT pdf_url FROM site_assessments/.test(sql)) return { rows: rows.filter((r) => r.id === p[0]) };
      if (/UPDATE site_assessments SET pdf_url/.test(sql)) { rows.find((r) => r.id === p[0]).pdf_url = p[1]; return { rows: [] }; }
      if (/UPDATE site_assessments SET note_at/.test(sql)) { rows.find((r) => r.id === p[0]).note_at = new Date(); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
  const uploads = []; const notes = []; const photoUploads = [];
  const documents = {
    configured: true,
    async ensureProjectFolder(id) { return { id: `folder-${id}` }; },
    async drive() { return { driveId: 'drv' }; },
    async _ensureChild(d, parent, name) { return { id: `${parent}/${name}` }; },
    async upload(parent, name, buf) { uploads.push({ parent, name, size: buf.length }); return { webUrl: `https://sp/${name}` }; },
  };
  const photos = { configured: true, async upload(kind, id, buf, o) { photoUploads.push({ kind, id, caption: o.caption }); return {}; } };
  const svc = new LmraService({ pool, documents, photos, notes: { async addDealNote(d, t) { notes.push({ d, t }); } } });

  const base = {
    clientId: 'abc12345-xyz', projectId: 'p1', blocks: ['pv'],
    answers: { ...allYes(['algemeen', 'pv']), P3: { answer: 'nee', resolved: true, measure: 'panelen pas na 10 u (wind)' } },
    team: [{ id: 'u1', name: 'Tom Tech' }, { id: 'u2', name: 'Jan Werk' }],
    signatures: [{ name: 'Tom Tech', png: PNG }, { name: 'Jan Werk', png: PNG }],
    photos: [{ questionId: 'P3', caption: 'windmeter', data: PNG }],
  };
  await assert.rejects(svc.create({ ...base, signatures: [base.signatures[0]] }, { name: 'Tom Tech' }), /Handtekening ontbreekt van: Jan Werk/);
  await assert.rejects(svc.create({ ...base, team: [] }, null), /aanwezig/);
  const r = await svc.create(base, { name: 'Tom Tech' });
  assert.strictEqual(r.assessment.result, 'measures');
  assert.deepStrictEqual(r.assessment.blocks, ['algemeen', 'pv']); // algemeen altijd
  // opnieuw versturen (slecht bereik) -> geen dubbel
  const again = await svc.create(base, { name: 'Tom Tech' });
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(rows.length, 1);
  // achtergrond afwerken
  for (let i = 0; i < 100 && !rows[0].note_at; i += 1) await new Promise((res) => setTimeout(res, 10)); // eslint-disable-line no-await-in-loop
  assert.strictEqual(uploads.length, 1);
  assert.strictEqual(uploads[0].parent, 'folder-p1/Veiligheid');
  assert.ok(/^LMRA .*Start met maatregelen\.pdf$/.test(uploads[0].name), uploads[0].name);
  assert.deepStrictEqual(photoUploads, [{ kind: 'risico', id: 1, caption: 'P3: windmeter' }]);
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].d, 'd1');
  assert.ok(/Start met maatregelen/.test(notes[0].t) && /P3/.test(notes[0].t) && /Tom Tech, Jan Werk/.test(notes[0].t) && /https:\/\/sp\//.test(notes[0].t));
  console.log('LMRA TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
