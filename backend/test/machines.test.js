const assert = require('assert');
const { MachineService, manualsFor, safetyFor, isAccessory } = require('../src/machines/machineService');

const P = (path) => { const s = path.split('/'); const name = s.pop(); return { id: `file-${path.replace(/[^A-Za-z0-9]/g, '')}`, name, path: s.join(' / '), isFolder: false }; };
const FILES = ['Machines/Makita/Haakse Slijper/DGA506.pdf', 'Machines/Makita/Haakse Slijper/DGA508.pdf', 'Machines/Makita/Haakse Slijper/DGA511.pdf', 'Machines/Makita/Haakse Slijper/GA9020.pdf', 'Machines/Makita/Haakse Slijper/Veiligheidskaart Haakse Slijper.pdf', 'Machines/Testo/Testo 922.pdf',
  'Machines/Rothenberger/Romax 3000.pdf', 'Machines/Spit/Spit D90 2020060390268.pdf', 'Machines/00 Veiligheidsinstructiekaarten/Veiligheidskaart Perstang.pdf', 'Machines/00 Veiligheidsinstructiekaarten/Veiligheidskaart Compressor.pdf', 'Machines/Tyrolit/Tyrolit DME 20 PWP.pdf'].map(P);
const names = (m) => manualsFor(m, FILES).map((f) => f.name);
assert.deepEqual([{ model: 'DGA 506' }, { model: 'DGA 50' }, { model: 'CA 9020', manual: 'GA9020' }, { model: 'CA 9020' }, { model: 'Testo 922' }, { model: 'Romax 3000 1.5800P' }, { model: 'DME 20 PWP 10980597' }, { model: 'BL 1850 B' }, { model: '…' }, {}].map(names),
  [['DGA506.pdf'], ['DGA506.pdf', 'DGA508.pdf'], ['GA9020.pdf'], [], ['Testo 922.pdf'], ['Romax 3000.pdf'], ['Tyrolit DME 20 PWP.pdf'], [], [], []]);
const card = (m) => safetyFor(m, manualsFor(m, FILES), FILES).map((f) => f.name);
assert.deepEqual(card({ name: 'Accu-Haakse Slijper 1', model: 'DGA 506' }), ['Veiligheidskaart Haakse Slijper.pdf']); assert.deepEqual(card({ name: 'Accu-Perstang', model: 'Romax 3000' }), ['Veiligheidskaart Perstang.pdf']);
assert.deepEqual(card({ name: '(Stekker) Compressor', model: 'OL 1850' }), ['Veiligheidskaart Compressor.pdf']); assert.deepEqual(card({ name: 'Temperatuurmeter', model: 'Testo 922' }), []);
assert.deepEqual(['Accu 1', 'DUO Accu Lader', 'Enkele Accu Lader 10', 'Accu-Lader', 'Accu-Boormachine', 'Accu Radio', 'Accu-Lamp'].map(isAccessory), [true, true, true, true, false, false, false]);

(async () => {
  if (!process.env.TEST_DATABASE_URL) { console.log('MACHINES OK (zonder databank)'); return; }
  const { Pool } = require('pg'); const fs = require('fs'); const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query('DROP SCHEMA IF EXISTS mach CASCADE; CREATE SCHEMA mach'); const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: '-c search_path=mach' });
  const sql = fs.readFileSync(`${__dirname}/../src/db/schema.sql`, 'utf8'); await pool.query(sql); await pool.query(sql);
  const folders = [{ id: 'dir-machines', name: 'Machines', path: '', isFolder: true }, { id: 'dir-slijper', name: 'Haakse Slijper', path: 'Machines / Makita', isFolder: true }, { id: 'dir-lev', name: 'Leveranciers', path: '', isFolder: true }, { id: 'f-lev', name: 'DGA506.pdf', path: 'Leveranciers / X', isFolder: false }];
  let down = false; const manuals = { configured: true, drive: async () => ({ driveId: 'd' }), _whole: async () => { if (down) throw new Error('weg'); return [...folders, ...FILES]; } };
  const s = new MachineService({ pool, manuals }); await pool.query("INSERT INTO repair_locations (name) VALUES ('Magazijn')");
  const lijst = [{ name: 'Berlingo', note: 'x', items: [{ brand: 'Makita ', name: 'Accu 1', model: 'BL 1850' }, { brand: 'Makita', name: 'Accu-Haakse  Slijper', model: 'DGA 506', serial: '12' }] }, { name: 'Magazijn', items: [{ brand: 'Makita', name: 'Slijper', model: 'DGA506', serial: '…' }, { name: '' }] }];
  assert.deepEqual(await s.importList(lijst, 'S'), { ok: true, count: 3 }); await assert.rejects(s.importList(lijst), /al machines/); await assert.rejects(s.importList([]), /Ongeldige/);
  let l = await s.list(); assert.deepEqual(l.locations.map((x) => x.name), ['Magazijn', 'Berlingo']); const a = l.items.find((x) => x.serial === '12'); const b = l.items.find((x) => x.location === 'Magazijn');
  assert.deepEqual([a.name, a.location, a.docs[0].name, a.safety.length, b.serial], ['Accu-Haakse Slijper', 'Berlingo', 'DGA506.pdf', 1, null]);
  const g = await s.get(a.id); assert.deepEqual([g.machine.id, g.same.map((x) => x.id)], [a.id, [b.id]]); await assert.rejects(s.get(999), /niet meer/);
  let f = await s.forItem('dir-slijper'); assert.deepEqual([f.units.length, f.inMachines], [2, true]); f = await s.forItem(FILES[0].id); assert.deepEqual([f.units.length, f.docs.length, f.safety.length], [2, 1, 1]); f = await s.forItem(FILES[1].id); assert.equal(f.units.length, 0);
  assert.equal((await s.forItem('dir-machines')).units.length, 0); assert.equal((await s.forItem('f-lev')).inMachines, false);
  await s.save(a.id, { ...a, locationId: b.locationId }, 'T'); assert.equal((await s.get(a.id)).machine.location, 'Magazijn'); await assert.rejects(s.save(a.id, { name: 'x', locationId: 99 }), /bestaat niet/); await assert.rejects(s.save(null, {}), /omschrijving/);
  const n = await s.save(null, { name: 'Nieuw' }); await s.remove(n.id); await assert.rejects(s.remove(n.id), /niet gevonden/);
  down = true; l = await s.list(); assert.equal(l.items.length, 3, 'SharePoint weg: plaatsen blijven zichtbaar');
  await pool.end(); await admin.query('DROP SCHEMA mach CASCADE'); await admin.end(); console.log('MACHINES OK');
})().catch((e) => { console.error(e); process.exit(1); });
