// Project afsluiten: Teamleader-project dicht, deal verzetten, kaart weg.
const assert = require('assert');
const { ProjectCloser } = require('../src/phases/projectCloser');

const PH = ['Nieuw', 'Materialen besteld', 'Afgewerkt', 'Geweigerd'].map((name, i) => ({ id: `f${i}`, name }));
function make(row, { legacyStatus = 'active', v2 = 'open', failOn = [], linked = [], dealPhase = 'f1', phases = PH } = {}) {
  const calls = []; const sql = []; const local = [];
  const r = { project_id: 'p1', deal_id: 'd1', current_phase_code: '07', closed: false, ...row };
  const closer = new ProjectCloser({
    client: {
      listAll: async (ep) => (ep === 'dealPhases' ? phases : linked),
      call: async (ep, body) => {
        if (failOn.includes(ep)) throw new Error(`${ep} stuk`);
        if (ep === 'projects.info') return { data: { status: legacyStatus } };
        if (ep === 'projects-v2/projects.info') return { data: { status: v2 } };
        calls.push([ep, body]); return {};
      },
    },
    dealsApi: { getDeal: async () => ({ id: 'd1', status: 'won', pipeline: { id: 'pl' }, current_phase: { id: dealPhase } }) },
    projectsRepo: { getProjectRow: async () => (row === null ? null : r), setLocalPhaseDone: async (id, c) => local.push(c) },
    pool: { query: async (q, p) => { sql.push([q, p]); return { rows: [] }; } },
  });
  return { closer, calls, sql, local };
}

(async () => {
  // voorbeeld
  let t = make({ legacy_project_id: 'L1' });
  const pv = await t.closer.preview('p1');
  assert.deepStrictEqual([pv.deal.willMove, pv.deal.target, pv.deal.current], [true, 'Afgewerkt', 'Materialen besteld']);
  assert.strictEqual(t.calls.length, 0, 'voorbeeld schrijft niets');

  // gewoon project: oude + nieuwe module dicht, deal verzet, kaart gesloten
  let r = await t.closer.close('p1', { author: 'Steven' });
  assert.deepStrictEqual(t.calls.map((c) => c[0]), ['projects.close', 'projects-v2/projects.close', 'deals.move']);
  assert.deepStrictEqual(t.calls[1][1], { id: 'p1', closing_strategy: 'none' });
  assert.deepStrictEqual(r, { ok: true, teamleader: 'closed', deal: { moved: true, to: 'Afgewerkt' } });
  assert.ok(t.sql.some(([q]) => /closed = TRUE/.test(q)));
  assert.strictEqual(t.local.length, 0);

  // in Teamleader al gesloten en deal al op Afgewerkt: niets opnieuw
  t = make({ legacy_project_id: 'L1' }, { legacyStatus: 'done', v2: 'closed', dealPhase: 'f2' });
  r = await t.closer.close('p1');
  assert.deepStrictEqual([r.teamleader, t.calls.length, r.deal.moved], ['already', 0, false]);
  assert.ok(!r.deal.error);

  // Teamleader weigert: niets in de cockpit gewijzigd, deal niet aangeraakt
  t = make({ legacy_project_id: 'L1' }, { failOn: ['projects.close'] });
  await assert.rejects(t.closer.close('p1'), /stuk/);
  assert.strictEqual(t.sql.length + t.calls.length, 0);
  t = make({}, { failOn: ['projects-v2/projects.close'] });
  await assert.rejects(t.closer.close('p1'), /stuk/);
  assert.strictEqual(t.sql.length, 0);

  // deal verzetten mislukt: project blijft dicht, fout teruggemeld; fase Afgewerkt bestaat niet -> gemeld
  t = make({ legacy_project_id: 'L1' }, { failOn: ['deals.move'] });
  r = await t.closer.close('p1');
  assert.ok(r.ok && /stuk/.test(r.deal.error));
  t = make({}, { phases: PH.filter((x) => x.name !== 'Afgewerkt') });
  r = await t.closer.close('p1');
  assert.ok(r.deal.error && !t.calls.some((c) => c[0] === 'deals.move'));

  // cockpit-project: alle fasen lokaal klaar; enkel het open TL-project van precies deze deal
  t = make({ local_only: true, cockpit_managed: true }, { linked: [
    { id: 'a', status: 'open', deals: [{ id: 'd1' }] }, { id: 'b', status: 'open', deals: [{ id: 'ander' }] },
    { id: 'c', status: 'open', deals: [{ id: 'd1' }, { id: 'd2' }] }, { id: 'd', status: 'closed', deals: [{ id: 'd1' }] }] });
  await t.closer.close('p1');
  assert.deepStrictEqual(t.calls.map((c) => c[1].id), ['a', 'd1']);
  assert.strictEqual(t.local.length, 7);

  // oud sjabloon zonder herkende fase (staat niet op de Kanban)
  t = make({ current_phase_code: null, legacy_project_id: 'L1' });
  r = await t.closer.close('p1');
  assert.deepStrictEqual([r.teamleader, r.deal.to], ['closed', 'Afgewerkt']);

  // niet in de laatste fase, al gesloten, onbekend
  await assert.rejects(make({ current_phase_code: '06' }).closer.close('p1'), (e) => e.status === 409);
  await assert.rejects(make({ closed: true }).closer.close('p1'), (e) => e.status === 409);
  await assert.rejects(make(null).closer.close('p1'), (e) => e.status === 404);
  console.log('projectClose.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
