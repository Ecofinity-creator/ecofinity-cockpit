const assert = require('assert');
const { PhotoService, attachEventPhotos, eventPhotoSetId, KINDS } = require('../src/photos/photoService');

assert.ok(KINDS.afspraak && KINDS.afspraak.table === 'event_photo_sets');
assert.ok(/^AFS-0007 Wim Cooman 2027-01-07/.test(KINDS.afspraak.label({ id: 7, customer_name: 'Wim Cooman', event_date: '2027-01-07' })));

(async () => {
  // fotoset + verhuizen naar het verslag
  const db = { sets: [], photos: [{ id: 1, kind: 'afspraak', entity_id: 3 }, { id: 2, kind: 'afspraak', entity_id: 3 }, { id: 3, kind: 'afspraak', entity_id: 9 }] };
  const q = async (sql, p) => {
    if (/SELECT id FROM event_photo_sets WHERE event_id/.test(sql)) return { rows: p[0] === 'ev1' ? [{ id: 3 }] : [] };
    if (/UPDATE photos SET kind/.test(sql)) { let n = 0; for (const ph of db.photos) if (ph.kind === 'afspraak' && ph.entity_id === p[2]) { ph.kind = p[0]; ph.entity_id = p[1]; n += 1; } return { rowCount: n }; }
    throw new Error('onverwacht ' + sql);
  };
  assert.strictEqual(await eventPhotoSetId(q, 'ev1'), 3);
  assert.strictEqual(await eventPhotoSetId(q, 'ev2'), null);
  assert.strictEqual(await attachEventPhotos(q, 'ev1', 'bezoek', 42), 2);
  assert.deepStrictEqual(db.photos.map((x) => [x.kind, x.entity_id]), [['bezoek', 42], ['bezoek', 42], ['afspraak', 9]]);
  assert.strictEqual(await attachEventPhotos(q, 'ev2', 'werkbon', 5), 0);

  // late upload uit de wachtrij: verslag bestaat al -> foto meteen bij het verslag
  const svc = new PhotoService({ pool: { query: async (sql, p) => {
    if (/FROM event_photo_sets WHERE id/.test(sql)) return { rows: [{ event_id: 'ev1' }] };
    if (/FROM visit_reports WHERE event_id/.test(sql)) return { rows: [] };
    if (/FROM work_orders/.test(sql)) return { rows: [{ id: 17 }] };
    throw new Error('onverwacht ' + sql);
  } } });
  assert.deepStrictEqual(await svc._eventTarget(3), { kind: 'werkbon', id: 17 });
  await assert.rejects(svc.eventSet('bad id!'), /Ongeldige afspraak/);
  console.log('EVENT PHOTOS OK');
})().catch((e) => { console.error(e); process.exit(1); });
