const assert = require('assert');
const { FolderMover, findCandidates, normName } = require('../src/mail/folderMover');

assert.strictEqual(normName('ADEC Electro BV'), 'adec electro');
assert.strictEqual(normName("Annemie D'Haeyer"), 'annemie d haeyer');
const flat = [
  { path: 'Offertes/Anke Verleysen', norm: 'anke verleysen', sorted: 'anke verleysen' },
  { path: 'Offertes/PV/Davy Lootens', norm: 'davy lootens', sorted: 'davy lootens' },
];
assert.strictEqual(findCandidates(flat, 'Verleysen Anke').length, 1); // andere volgorde
assert.strictEqual(findCandidates(flat, 'Davy Lootens')[0].path, 'Offertes/PV/Davy Lootens'); // in categoriemap
assert.strictEqual(findCandidates(flat, 'Davy').length, 0); // geen halve namen
assert.strictEqual(findCandidates(flat, 'PV').length, 0);

// --- nep-mailbox ---
function fakeMailbox() {
  let n = 0;
  const folders = new Map(); // id -> { id, name, parent, messages: [] }
  const add = (name, parent, msgs = 0) => { const id = `f${++n}`; folders.set(id, { id, displayName: name, parent, messages: Array.from({ length: msgs }, (_, i) => `${id}-m${i}`) }); return id; };
  folders.set('root', { id: 'root', displayName: 'root', parent: null, messages: [] });
  const off = add('Offertes', 'root');
  const lop = add('Lopende projecten', 'root');
  add('Postvak IN', 'root');
  const anke = add('Anke Verleysen', off, 3); add('Warmtepomp', anke, 4);
  const pv = add('PV', off); add('Davy Lootens', pv, 2);
  add('Jan Peeters', off, 1); add('Jan Peeters', pv, 1); // twijfel
  const wp = add('Warmtepompen', off); add('Nils De Smet', wp, 1); add('Patrick DEKENS', pv, 1);
  const bart = add('Bart Klinck', off, 2); add('Offerte', bart, 1);
  const bartLop = add('Bart Klinck', lop, 5); add('Offerte', bartLop, 0); // samenvoegen
  const kids = (id) => [...folders.values()].filter((f) => f.parent === id);
  const info = (f) => ({ id: f.id, displayName: f.displayName, childFolderCount: kids(f.id).length, totalItemCount: f.messages.length });
  const calls = [];
  const graph = {
    configured: true,
    async request(method, url, body) {
      calls.push(`${method} ${url}`);
      const id = (re) => decodeURIComponent((url.match(re) || [])[1] || '');
      if (method === 'GET' && /childFolders/.test(url)) { const p = id(/mailFolders\/([^/]+)\/childFolders/); return { value: kids(p === 'msgfolderroot' ? 'root' : p).map(info) }; }
      if (method === 'GET' && /\/messages\?/.test(url)) { const f = folders.get(id(/mailFolders\/([^/]+)\/messages/)); return { value: f.messages.slice(0, 50).map((m) => ({ id: m })) }; }
      if (method === 'POST' && /mailFolders\/[^/]+\/move/.test(url)) { folders.get(id(/mailFolders\/([^/]+)\/move/)).parent = body.destinationId; return {}; }
      if (method === 'POST' && /messages\/[^/]+\/move/.test(url)) {
        const m = id(/messages\/([^/]+)\/move/);
        for (const f of folders.values()) { const i = f.messages.indexOf(m); if (i >= 0) f.messages.splice(i, 1); }
        folders.get(body.destinationId).messages.push(m); return {};
      }
      if (method === 'GET' && /mailFolders\/[^/?]+\?/.test(url)) return info(folders.get(id(/mailFolders\/([^/?]+)\?/)));
      if (method === 'DELETE') { folders.get(id(/mailFolders\/([^/?]+)$/)).parent = 'deleted'; return null; }
      throw new Error('onverwacht ' + method + ' ' + url);
    },
  };
  return { folders, kids, graph, calls, ids: { off, lop, anke, bart, bartLop } };
}

function fakePool(deals) {
  const settings = new Map(); const moves = new Map();
  return {
    moves,
    settings,
    async query(sql, p) {
      if (/FROM settings/.test(sql)) return { rows: settings.has(p[0]) ? [{ value: settings.get(p[0]) }] : [] };
      if (/INTO settings/.test(sql)) { settings.set(p[0], JSON.parse(p[1])); return { rows: [] }; }
      if (/FROM deals d/.test(sql) && /mail_folder_moves m ON/.test(sql) && /LEFT JOIN mail_folder_moves/.test(sql)) return { rows: deals.map((d) => ({ ...d, move_status: (moves.get(d.deal_id) || {}).status })) };
      if (/INTO mail_folder_moves/.test(sql)) { moves.set(p[0], { status: p[1], path: p[2], detail: p[3], candidate: p[4] }); return { rows: [] }; }
      throw new Error('onverwachte query ' + sql);
    },
  };
}

(async () => {
  const recent = new Date(Date.now() - 3 * 864e5);
  const deals = [
    { deal_id: 'd1', customer: 'Verleysen Anke', deal_closed_at: recent },
    { deal_id: 'd2', customer: 'Davy Lootens', deal_closed_at: recent },
    { deal_id: 'd3', customer: 'Jan Peeters', deal_closed_at: recent },
    { deal_id: 'd4', customer: 'Bart Klinck', deal_closed_at: recent },
    { deal_id: 'd5', customer: 'Nieuwe Klant', deal_closed_at: recent },
    { deal_id: 'd6', customer: 'Nils De Smet', deal_closed_at: new Date('2024-03-02') }, // oud
    { deal_id: 'd7', customer: 'Patrick Dekens', deal_closed_at: recent }, // openstaande offerte
  ];
  const mb = fakeMailbox();
  const pool = fakePool(deals);
  const mover = new FolderMover({ graph: mb.graph, pool, mailbox: 'shared@ecofinity.eu', getOpenCustomers: async () => ['Dekens Patrick', 'Iemand Anders'] });

  // standaard = voorbeeld: niets verplaatst
  let st = await mover.run({ force: true });
  assert.strictEqual(st.mode, 'preview');
  assert.strictEqual(st.wouldMove, 3);
  assert.strictEqual(pool.moves.get('d1').status, 'preview');
  assert.strictEqual(pool.moves.get('d3').status, 'ambiguous');
  assert.strictEqual(pool.moves.get('d5').status, 'notfound');
  // oude deal en klant met openstaande offerte: twijfel, met kandidaat-map voor "Toch verplaatsen"
  assert.strictEqual(pool.moves.get('d6').status, 'ambiguous');
  assert.ok(/meer dan 30 dagen/.test(pool.moves.get('d6').detail));
  assert.ok(pool.moves.get('d6').candidate);
  assert.strictEqual(pool.moves.get('d7').status, 'ambiguous');
  assert.ok(/openstaande offerte/.test(pool.moves.get('d7').detail));
  assert.ok(!mb.calls.some((c) => c.startsWith('POST')));

  await mover.saveSettings({ mode: 'on' });
  st = await mover.run({ force: true });
  assert.strictEqual(st.moved, 3, JSON.stringify(st));
  // Anke: hele map (met submap Warmtepomp) onder Lopende projecten
  assert.strictEqual(mb.folders.get(mb.ids.anke).parent, mb.ids.lop);
  assert.strictEqual(mb.kids(mb.ids.anke)[0].displayName, 'Warmtepomp');
  // Davy: uit de categoriemap PV gehaald
  assert.ok(mb.kids(mb.ids.lop).some((f) => f.displayName === 'Davy Lootens'));
  // Bart: samengevoegd in de bestaande map, lege offertemap naar verwijderd
  assert.strictEqual(mb.folders.get(mb.ids.bartLop).messages.length, 7);
  assert.strictEqual(mb.kids(mb.ids.bartLop).find((f) => f.displayName === 'Offerte').messages.length, 1);
  assert.strictEqual(mb.folders.get(mb.ids.bart).parent, 'deleted');
  assert.ok(/samengevoegd/.test(pool.moves.get('d4').detail));
  // oude deal / openstaande offerte: niet verplaatst
  assert.ok(!mb.kids(mb.ids.lop).some((f) => ['Nils De Smet', 'Patrick DEKENS'].includes(f.displayName)));
  // twijfel en niet gevonden: onaangeroerd
  assert.strictEqual(pool.moves.get('d3').status, 'ambiguous');
  assert.strictEqual(pool.moves.get('d5').status, 'notfound');

  // volgende ronde: al verplaatst -> niets meer
  const before = mb.calls.filter((c) => c.startsWith('POST')).length;
  await mover.run({ force: true });
  assert.strictEqual(mb.calls.filter((c) => c.startsWith('POST')).length, before);
  console.log('FOLDER MOVER TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
