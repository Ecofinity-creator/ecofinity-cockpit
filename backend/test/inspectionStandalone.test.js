const assert = require('assert');
const { InspectionService } = require('../src/inspections/inspectionService');

// Losse keuring: zonder project, wel aan een klant gekoppeld, op een voorziene keuringsdag.
(async () => {
  const rows = new Map();
  const days = new Map([['2099-03-05', { day: '2099-03-05', capacity: 2 }]]);
  const pool = { async query(sql, p = []) {
    if (/SELECT day, capacity FROM inspection_days WHERE day/.test(sql)) return { rows: days.has(p[0]) ? [days.get(p[0])] : [] };
    if (/SELECT count\(\*\)::int AS n FROM inspection_requests/.test(sql)) return { rows: [{ n: [...rows.values()].filter((r) => r.chosen_day === p[0] && ['sent', 'confirmed'].includes(r.status)).length }] };
    if (/INSERT INTO inspection_requests \(project_id, token, proposed_day, chosen_day, status, standalone/.test(sql)) {
      const [id, token, day, name, tlId, tlType, description, author, rrnP, eanP, pk, pt, note, address] = p;
      rows.set(id, { project_id: id, token, proposed_day: day, chosen_day: day, status: 'confirmed', standalone: true, customer_name: name, customer_tl_id: tlId,
        customer_tl_type: tlType, description, created_by: author, rrn_pending: rrnP, ean_pending: eanP, pref_kind: pk, pref_time: pt, office_note: note, address, rrn_ok: false, ean_ok: false });
      return { rows: [] };
    }
    if (/WHERE q.project_id = \$1/.test(sql)) {
      assert.ok(/LEFT JOIN projects/.test(sql) && /COALESCE\(d.customer_tl_id, q.customer_tl_id\)/.test(sql), 'losse keuring: klant van de aanvraag zelf');
      const r = rows.get(p[0]); return { rows: r ? [{ ...r, customer: r.customer_name, deal_id: null }] : [] };
    }
    if (/SET rrn_ok = rrn_ok OR/.test(sql)) { Object.assign(rows.get(p[0]), { rrn_ok: true, rrn_pending: null }); return { rows: [] }; }
    if (/FROM settings/.test(sql) || /INSERT INTO settings/.test(sql)) return { rows: [] };
    if (/SELECT \* FROM inspection_requests WHERE project_id = \$1/.test(sql)) return { rows: rows.has(p[0]) ? [rows.get(p[0])] : [] };
    if (/WHERE standalone AND/.test(sql)) return { rows: [...rows.values()].filter((r) => r.standalone) };
    if (/DELETE FROM inspection_requests/.test(sql)) { rows.delete(p[0]); return { rows: [] }; }
    throw new Error('onverwachte query: ' + sql.slice(0, 80));
  } };
  const calls = [];
  const client = { async listAll() { return [{ id: 'f-rrn', context: 'company', label: 'Rijksregister nummer' }, { id: 'f-ean', context: 'company', label: 'EAN' },
    { id: 'c-rrn', context: 'contact', label: 'Rijksregister nummer' }, { id: 'c-ean', context: 'contact', label: 'EAN' }]; },
  async call(ep, body) { calls.push([ep, body]); return {}; } };
  const svc = new InspectionService({ pool, client });

  // klant verplicht, enkel op een voorziene keuringsdag
  await assert.rejects(() => svc.createStandalone({ day: '2099-03-05', customer: {} }), (e) => e.status === 400 && /klant/.test(e.message));
  await assert.rejects(() => svc.createStandalone({ day: '2099-03-06', customer: { name: 'X' } }), (e) => e.status === 400 && /voorziene keuringsdag/.test(e.message));

  const rrn = (base) => base + String(97 - (Number(base) % 97)).padStart(2, '0');
  const a = await svc.createStandalone({ day: '2099-03-05', customer: { type: 'company', id: 'co1', name: 'Bakkerij Peeters', address: 'Markt 1, 9660 Brakel' },
    description: 'Keuring elektrische installatie', rrn: rrn('850730033'), author: 'Steven' });
  assert.ok(/^los-[0-9a-f]{16}$/.test(a.id));
  const r = rows.get(a.id);
  assert.strictEqual(r.status, 'confirmed');
  assert.strictEqual(r.chosen_day, '2099-03-05');
  assert.strictEqual(r.address, 'Markt 1, 9660 Brakel');
  assert.deepStrictEqual(calls[0][0], 'companies.update', 'RRN naar het bedrijf in Teamleader');
  assert.ok(r.rrn_ok && !r.rrn_pending, 'RRN niet in de cockpit bewaard');

  // klant zonder Teamleader-fiche mag, maar dan geen RRN/EAN
  await assert.rejects(() => svc.createStandalone({ day: '2099-03-05', customer: { name: 'Jan' }, rrn: rrn('850730033') }), (e) => e.status === 400);
  await svc.createStandalone({ day: '2099-03-05', customer: { name: 'Jan Zonder TL' } });
  // dag volzet
  await assert.rejects(() => svc.createStandalone({ day: '2099-03-05', customer: { name: 'Derde' } }), (e) => e.status === 409);

  // uitnodiging (Voorstel keuringsdatum) voor een losse keuring: dag blijft, link naar het formulier
  const prep = await svc.prepare(a.id);
  assert.strictEqual(prep.day, '2099-03-05'); assert.strictEqual(prep.confirmed, false); assert.ok(/\/keuring\//.test(prep.url));
  const list = await svc.listStandalone({ from: '2099-01-01' });
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].chosenDay, '2099-03-05');
  await svc.deleteStandalone(a.id);
  assert.ok(!rows.has(a.id));
  console.log('INSPECTION STANDALONE OK');
})().catch((e) => { console.error(e); process.exit(1); });
