const assert = require('assert');
const { mapLegacyMilestones, pickLegacyProject } = require('../src/teamleader/projectsApi');
const LiveProjectSync = require('../src/sync/liveProjectSync');
const SyncEngine = require('../src/sync/syncEngine');

const NAMES = ['Bij bestelling', 'Materiaal bestellen', 'Materialen in afwachting van levering', 'Uitvoering in te plannen',
  'Uitvoering ingepland', 'Uitvoering afgewerkt', 'Administratie afgewerkt'];
// alle datums in het verleden: de status moet beslissen, niet de datum
const MS = (closedCount, extra = []) => [...NAMES.map((name, i) => ({ id: 'm' + i, name, starts_on: `2026-0${i + 1}-01`, due_on: `2026-0${i + 1}-08`, status: i < closedCount ? 'closed' : 'open' })), ...extra];

(async () => {
  assert.deepEqual(mapLegacyMilestones(MS(3)).map((p) => p.closed), [true, true, true, false, false, false, false]);

  assert.equal(pickLegacyProject([{ id: 'a', title: 'X' }], 'Y').id, 'a', 'enige kandidaat');
  assert.equal(pickLegacyProject([{ id: 'a', title: 'WP' }, { id: 'b', title: 'PV' }], 'pv').id, 'b', 'op titel');
  assert.equal(pickLegacyProject([{ id: 'a', title: 'PV', status: 'done' }, { id: 'b', title: 'PV', status: 'active' }], 'PV').id, 'b', 'lopende');
  assert.equal(pickLegacyProject([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], 'C'), null, 'niet gokken');
  assert.equal(pickLegacyProject(undefined, 'C'), null);

  const snaps = [];
  const pool = { query: async (sql) => (/SELECT deal_id FROM deals/.test(sql) ? { rows: [{ deal_id: 'd1' }, { deal_id: 'd2' }, { deal_id: 'd3' }, { deal_id: 'd4' }] } : { rows: [], rowCount: 0 }) };
  const projectsRepo = { upsertProjectSnapshot: async (s) => snaps.push(s), recomputePriorityByDealClosedAt: async () => {} };
  const settingsRepo = { getPhaseAliases: async () => [], setLastSyncTimestamp: async () => {} };
  const legacyPhases = { L1: MS(3), L2: MS(7), L3: MS(1, [{ id: 'x', name: '10% na oplevering', starts_on: '2026-09-01', status: 'open' }]) };
  const projectsApi = {
    detectModuleVersion: async () => 'v2',
    listOpenProjectsV2: async () => [
      { id: 'p1', title: 'WP', dealIds: ['d1'] }, { id: 'p2', title: 'PV', dealIds: ['d2'] },
      { id: 'p3', title: 'Batt', dealIds: ['d3'] }, { id: 'p4', title: 'Laadpaal', dealIds: ['d4'] },
    ],
    listLegacyProjectsByDeal: async () => new Map([['d1', [{ id: 'L1', title: 'WP' }]], ['d2', [{ id: 'L2', title: 'PV' }]], ['d3', [{ id: 'L3', title: 'Batt' }]]]),
    listLegacyPhases: async (id) => mapLegacyMilestones(legacyPhases[id]),
    listGroupsV2: async () => NAMES.map((title) => ({ id: title, title, start_date: '2026-01-01', end_date: '2026-01-02' })),
  };
  const engine = new SyncEngine({ dealsApi: {}, projectsApi, dealsRepo: {}, projectsRepo, settingsRepo });
  const live = new LiveProjectSync({ client: { call: async () => ({ data: [] }) }, projectsApi, dealsApi: {}, dealsRepo: {}, syncEngine: engine, pool, settingsRepo });
  const r = await live.run();
  assert.equal(r.error, null, r.error);
  assert.equal(r.phaseFromLegacy, 3); assert.equal(r.phaseFromDates, 1);
  const s = (id) => snaps.find((x) => x.projectId === id);
  assert.equal(s('p1').currentPhaseCode, '04', 'eerste fase die niet klaar staat, ook al zijn alle datums voorbij');
  assert.equal(s('p1').closed, false); assert.equal(s('p1').dataIssue, null);
  assert.equal(s('p2').closed, true, 'Administratie afgewerkt klaar = project afgewerkt');
  assert.equal(s('p3').currentPhaseCode, '02', 'extra groep blokkeert de fase niet');
  assert.equal(s('p3').unknownPhaseLabel, null, 'facturatieschijf is geen onbekende fase');
  assert.equal(s('p4').closed, false); assert.ok(s('p4').dataIssue, 'terugval gemeld');
  console.log('LEGACY PHASE TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// --- webhooks: milestone op klaar -> project meteen herberekend met de status uit de oude module
(async () => {
  const snaps = [];
  const projectsRepo = {
    findByLegacyProjectId: async (id) => (id === 'L9' ? { project_id: 'p9', deal_id: 'd9', project_title: 'WP' } : null),
    getLegacyProjectId: async () => null,
    upsertProjectSnapshot: async (s) => snaps.push(s),
    recomputePriorityByDealClosedAt: async () => {},
  };
  const projectsApi = {
    getLegacyProjectIdForMilestone: async (id) => (id === 'm-x' ? 'L9' : null),
    listLegacyPhases: async () => mapLegacyMilestones(MS(4)),
  };
  const engine = new SyncEngine({ dealsApi: {}, projectsApi, dealsRepo: {}, projectsRepo, settingsRepo: { getPhaseAliases: async () => [] } });
  await engine.handleWebhookEvent({ type: 'milestone.updated', details: { id: 'm-x', type: 'milestone' } });
  assert.equal(snaps.length, 1); assert.equal(snaps[0].projectId, 'p9'); assert.equal(snaps[0].currentPhaseCode, '05');
  assert.equal(engine.recentWebhooks[0].type, 'milestone.updated');
  console.log('WEBHOOK MILESTONE TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });

// Facturatieschijven in een project zijn geen fasen (niet melden als onbekende fase)
{
  const { isBillingGroup } = require('../src/sync/syncEngine');
  const assert2 = require('assert');
  assert2.equal(isBillingGroup('70% na plaatsing en opstart'), true);
  assert2.equal(isBillingGroup('10% na oplevering'), true);
  assert2.equal(isBillingGroup('Nazorgcontrole'), false);
  assert2.equal(isBillingGroup('Fase 1'), false);
  assert2.equal(isBillingGroup('Werkbon-uren (Uurivo)'), true);
  assert2.equal(isBillingGroup('Werkbon-uren'), true);
  assert2.equal(isBillingGroup('Bij levering van de materialen'), true);
  assert2.equal(isBillingGroup('Na plaatsing van de materialen'), true);
  assert2.equal(isBillingGroup('Bij bestelling'), false, 'echte fase blijft');
  const { resolvePhaseCode } = require('../src/phases/phaseModel');
  assert2.equal(resolvePhaseCode('Na plaatsing van de materialen', [{ alias: 'Na plaatsing van de materialen', code: '06' }]), null, 'schijf nooit als fase, ook niet met koppeling');
  assert2.equal(resolvePhaseCode('Materialen geleverd', [{ alias: 'Materialen geleverd', code: '03' }]), null, 'oud sjabloon: genegeerd');
  console.log('BILLING GROUP FILTER OK');
}

// Project met ENKEL facturatieschijven -> niet in fase 01 zetten
(async () => {
  const assert3 = require('assert');
  const SyncEngine = require('../src/sync/syncEngine');
  const saved = [];
  const engine = new SyncEngine({ dealsApi: {}, projectsApi: {}, dealsRepo: {},
    projectsRepo: { upsertProjectSnapshot: async (x) => saved.push(x), getLocalPhasesDone: async (id) => (id === 'pl' ? { '02': new Date(), '03': new Date() } : {}) }, settingsRepo: { getPhaseAliases: async () => [] } });
  const d = await engine.saveProjectSnapshot('d1', { id: 'px', title: 'Lucht-lucht', phases: [
    { title: '30% bij bestelling', closed: true }, { title: '70% na plaatsing en opstart', closed: false }] }, [], { statusSource: 'legacy' });
  assert3.equal(d.currentPhaseCode, '02', '30% klaar -> gewone doorloop: Materiaal bestellen');
  assert3.equal(saved[0].currentPhaseCode, '02');
  assert3.equal(saved[0].cockpitManaged, true, 'fasen beheerd in de cockpit');
  assert3.ok(!saved[0].dataIssue, 'geen foutmelding meer');
  const dOpen = await engine.saveProjectSnapshot('d3', { id: 'pz', title: 'WP', phases: [
    { title: 'Bij bestelling 30%', closed: false }, { title: '70% na uitvoering', closed: false }] }, [], {});
  assert3.equal(dOpen.currentPhaseCode, '01', 'nog niets klaar -> Bij bestelling');
  const dDone = await engine.saveProjectSnapshot('d4', { id: 'pw', title: 'WP', phases: [
    { title: '30% bij bestelling', closed: true }, { title: '70% na uitvoering', closed: true }] }, [], { statusSource: 'legacy' });
  assert3.equal(dDone.currentPhaseCode, '07', '70% klaar -> alles t.e.m. Uitvoering afgewerkt klaar, nu administratie');
  const dLocal = await engine.saveProjectSnapshot('d6', { id: 'pl', title: 'WP', phases: [
    { title: '30% bij bestelling', closed: true }, { title: '70% na uitvoering', closed: false }] }, [], {});
  assert3.equal(dLocal.currentPhaseCode, '04', '02 en 03 in de cockpit klaar -> Uitvoering in te plannen (planningswachtrij)');
  const dOther = await engine.saveProjectSnapshot('d5', { id: 'pv', title: 'X', phases: [
    { title: '10% na oplevering', closed: false }] }, [], {});
  assert3.equal(dOther.currentPhaseCode, null, 'onherkenbare schijf -> niet in de doorloop');
  assert3.match(saved[saved.length - 1].dataIssue, /enkel facturatieschijven/);
  // gewoon project met fasen + schijf blijft werken
  const d2 = await engine.saveProjectSnapshot('d2', { id: 'py', title: 'WP', phases: [
    { title: 'Bij bestelling', closed: true }, { title: '30% bij bestelling', closed: true }, { title: 'Materiaal bestellen', closed: false }] }, [], { statusSource: 'legacy' });
  assert3.equal(d2.currentPhaseCode, '02');
  console.log('ONLY BILLING GROUPS OK');
})().catch((e) => { console.error(e); process.exit(1); });
