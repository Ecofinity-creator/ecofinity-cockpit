const assert = require('assert');
const P = require('../src/materials/deliveryMailParse');

// Mitsubishi: "Uw bestelling Davy Pollaert is geladen"
const mee = { subject: 'Uw bestelling Davy Pollaert is geladen', body: 'Beste klant,\n\nIn bijlage ontvangt u een overzicht van het materiaal dat voor u werd geladen.\n\nZending 99468221 is verzonden via GHEERAERT,\nLink: https://my.gheeraert.be/TrackOrder?TrackID=ME99468221\n', receivedAt: '2026-12-15T09:08:00Z' };
assert.ok(P.looksLikeDelivery(mee));
let x = P.extract(mee);
assert.strictEqual(x.status, 'verzonden');
assert.strictEqual(x.date, '2026-12-16'); assert.strictEqual(x.dateSource, 'geschat');
assert.strictEqual(x.trackingUrl, 'https://my.gheeraert.be/TrackOrder?TrackID=ME99468221');
assert.strictEqual(x.shipmentNo, '99468221');
assert.deepStrictEqual(P.references(mee), ['Davy Pollaert']);

// Facq: referentie in het onderwerp, expliciete leverdatum in de PDF
const facq = { subject: '834578 - 31589690 Ref : THIBAULT VO-DIKKELE vvw aanvoer', body: 'Jouw Facq-bestelling staat klaar.', pdfText: 'LEVERINGSBON\nLeverdatum: 18-12-2026\nUw referentie: THIBAULT VO-DIKKELE', receivedAt: '2026-12-15T03:46:00Z' };
x = P.extract(facq);
assert.strictEqual(x.status, 'klaar'); assert.strictEqual(x.date, '2026-12-18'); assert.strictEqual(x.dateSource, 'mail');
assert.ok(P.references(facq).some((r) => /THIBAULT VO-DIKKELE/.test(r)));
// geleverd zonder datum -> ontvangstdag; vrijdag verzonden -> maandag
assert.strictEqual(P.extract({ subject: 'Uw bestelling werd geleverd', receivedAt: '2026-12-15T10:00:00Z' }).date, '2026-12-15');
assert.strictEqual(P.extract({ subject: 'Bestelling verzonden', receivedAt: '2026-12-18T10:00:00Z' }).date, '2026-12-21');
assert.strictEqual(P.firstDate('levering op 5 januari 2027'), '2027-01-05');
assert.strictEqual(P.firstDate('31/02/2026'), null);
assert.ok(!P.looksLikeDelivery({ subject: 'The wait is over. Bold Keypad is here!', text: 'Pre-order yours today' }));

// projecten koppelen
const projects = [
  { projectId: 'a', customer: 'Davy Pollaert', supplierId: 3 },
  { projectId: 'b', customer: 'Familie De Smet' },
  { projectId: 'c', customer: 'Thibault Vandenbossche' },
  { projectId: 'd', customer: 'Peeters BV', orderRef: 'PO-55821' },
];
let m = P.matchProjects({ refs: ['Davy Pollaert'], fullText: mee.subject + mee.body, supplierId: 3 }, projects);
assert.ok(m.auto); assert.strictEqual(m.best.projectId, 'a'); assert.strictEqual(m.best.score, 90);
m = P.matchProjects({ refs: ['THIBAULT VO-DIKKELE vvw aanvoer'], fullText: facq.subject }, projects);
assert.ok(!m.auto, 'enkel voornaam -> niet zeker'); assert.strictEqual(m.best && m.best.projectId, undefined === m.best ? undefined : m.best.projectId);
m = P.matchProjects({ refs: [], fullText: 'Leveringsbon voor order PO-55821' }, projects);
assert.ok(m.auto); assert.strictEqual(m.best.projectId, 'd');
m = P.matchProjects({ refs: ['De Smet'], fullText: '' }, [...projects, { projectId: 'e', customer: 'Jan De Smet' }]);
assert.ok(!m.auto, 'twee kandidaten -> manueel'); assert.ok(m.candidates.length >= 2);

// leverancier aan het afzenderdomein
const sup = [{ id: 1, name: 'Facq', email: 'verkoop@facq.be' }, { id: 2, name: 'Mitsubishi', mail_domains: 'mee.com' }, { id: 3, name: 'X', webshop_url: 'https://shop.x.be' }];
assert.strictEqual(P.supplierFor('administratie@meb.mee.com', sup).id, 2);
assert.strictEqual(P.supplierFor('Verkoop@FACQ.be', sup).id, 1);
assert.strictEqual(P.supplierFor('info@onbekend.be', sup), null);
console.log('deliveryMailParse OK');
// orderbevestigingen (info@)
{
  const oc = { subject: 'Orderbevestiging 4500123456', body: 'Bedankt voor uw bestelling.', pdfText: 'ORDERBEVESTIGING\nUw referentie: Familie De Smet\nVerwachte leverdatum: 22/12/2026\nOrdernummer: 4500123456', receivedAt: '2026-12-15T13:00:00Z' };
  assert.ok(P.looksLikeDelivery(oc));
  const e = P.extract(oc);
  assert.strictEqual(e.status, 'bevestigd'); assert.strictEqual(e.date, '2026-12-22'); assert.strictEqual(e.orderNo, '4500123456');
  const w = P.extract({ subject: 'Order confirmation', pdfText: 'Leverweek: 2/2027', receivedAt: '2026-12-15T13:00:00Z' });
  assert.strictEqual(w.date, '2027-01-11'); assert.strictEqual(w.dateSource, 'week');
  assert.strictEqual(P.isoWeekMonday(2026, 51), '2026-12-14');
  // zonder datum: geen gok
  assert.strictEqual(P.extract({ subject: 'Bestelbevestiging', body: 'Wij bevestigen uw bestelling.', receivedAt: '2026-12-15T13:00:00Z' }).date, null);
  // onbekende afzenders: enkel sterk onderwerp, geen antwoorden
  assert.ok(P.looksLikeSupplierMail('Orderbevestiging 12345'));
  assert.ok(P.looksLikeSupplierMail('Uw bestelling Peeters is verzonden'));
  assert.ok(!P.looksLikeSupplierMail('RE: Orderbevestiging 12345'));
  assert.ok(!P.looksLikeSupplierMail('Vraag over de levering van mijn warmtepomp'));
  console.log('orderbevestiging OK');
}

// Project Zero (Odoo): "Delivery Order", geen maildomein ingevuld bij de leverancier
{
  const subject = 'PROJECT ZERO BV Delivery Order Ref P0WH/SHIP/51138';
  const body = 'De goederen worden momenteel voorbereid voor verzending, eerstdaags worden deze verzonden. Hierbij een overzicht van de zending en de eventuele backorders van uw bestelling: SO143641 - P0WH/SHIP/51138';
  assert.ok(P.looksLikeSupplierMail(subject));
  assert.ok(!P.looksLikeSupplierMail(`RE: ${subject}`));
  const e = P.extract({ subject, body, receivedAt: '2026-12-30T08:35:00Z' });
  assert.strictEqual(e.orderNo, 'SO143641'); assert.strictEqual(e.shipmentNo, 'P0WH/SHIP/51138');
  const sup = [{ id: 1, name: 'Project Zero BV' }, { id: 2, name: 'Facq', mail_domains: 'facq.be' }];
  assert.strictEqual(P.supplierFor('dieter@project-zero.be', sup).id, 1);
  assert.strictEqual(P.supplierFor('jan@project.be', sup), null);
  assert.strictEqual(P.supplierFor('jan@gmail.com', sup), null);
  assert.ok(P.matchProjects({ refs: [], fullText: body, orderNo: e.orderNo }, [{ projectId: 'a', customer: 'Jan Peeters', orderRef: 'SO143641' }]).auto);
}
