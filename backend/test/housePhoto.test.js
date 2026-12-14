const assert = require('assert');
const { HousePhotoService, addressVariants, orthoBbox } = require('../src/geo/housePhotoService');
assert.deepStrictEqual(addressVariants('Bambruggedorp 15, 9420 Erpe-Mere'), ['Bambruggedorp 15, 9420 Erpe-Mere', 'Bambruggedorp 15, 9420', 'Bambruggedorp 15 Erpe-Mere']);
assert.deepStrictEqual(addressVariants('Kerkstraat 3 bus 2, 9660 Brakel')[1], 'Kerkstraat 3, 9660');
assert.strictEqual(addressVariants('Lepelstraat 20+, 9660 Brakel')[0], 'Lepelstraat 20, 9660 Brakel');
assert.ok(addressVariants('Kerkstraat 12A, 9660 Brakel').includes('Kerkstraat 12, 9660 Brakel'));
const b = orthoBbox(100000, 170000); assert.strictEqual(b[2] - b[0], 70); assert.ok(Math.abs((b[3] - b[1]) - 43.8) < 0.1);
(async () => {
  const calls = [];
  const resp = (obj, type = 'application/json') => ({ ok: true, status: 200, headers: { get: () => type }, json: async () => obj, arrayBuffer: async () => new Uint8Array([1, 2]).buffer });
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('geolocation')) return url.includes('Erpe-Mere') && !url.includes('%2C%209420%20') ? resp({ LocationResult: [] }) : resp({ LocationResult: [{ Housenumber: '15', FormattedAddress: 'x', Location: { Lat_WGS84: 50.9, Lon_WGS84: 3.9, X_Lambert72: 110000, Y_Lambert72: 180000 } }] });
    if (url.includes('metadata')) return resp({ status: 'OK', date: '2023-05', location: { lat: 50.9, lng: 3.9 } });
    return resp(null, 'image/jpeg');
  };
  const s = new HousePhotoService({ googleKey: '', fetchImpl });
  const i = await s.info('Bambruggedorp 15, 9420 Erpe-Mere');
  assert.strictEqual(i.luchtfoto, true); assert.strictEqual(i.streetview, false); assert.strictEqual(i.streetviewConfigured, false);
  const img = await s.image('Bambruggedorp 15, 9420 Erpe-Mere', 'luchtfoto');
  assert.strictEqual(img.type, 'image/jpeg'); assert.ok(calls.at(-1).includes('CRS=EPSG:31370'));
  await assert.rejects(s.image('Bambruggedorp 15, 9420 Erpe-Mere', 'streetview'), /Geen straatbeeld/);
  const n = calls.length; await s.image('Bambruggedorp 15, 9420 Erpe-Mere', 'luchtfoto'); assert.strictEqual(calls.length, n, 'uit cache');
  const g = new HousePhotoService({ googleKey: 'k', fetchImpl });
  const gi = await g.info('Rue de la Gare 1, 7890 Ellezelles');
  assert.strictEqual(gi.streetview, true); assert.strictEqual(gi.streetviewDate, '2023-05');
  await g.image('Rue de la Gare 1, 7890 Ellezelles', 'streetview'); assert.ok(calls.at(-1).startsWith('https://maps.googleapis.com/maps/api/streetview?'));
  console.log('HOUSE PHOTO TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
