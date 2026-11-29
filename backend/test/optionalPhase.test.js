const assert = require('assert');
const { deriveCurrentProjectPhase, resolvePhaseCode } = require('../src/phases/phaseModel');

const h = (codes, doneUpTo) => Object.fromEntries(codes.map((c, i) => [c, { done: i < doneUpTo }]));
const OLD = ['01', '02', '03', '04', '05', '06', '07'];
const NEW = ['01', '02', '03', '03b', '04', '05', '06', '07'];
const derive = (phaseHistory) => deriveCurrentProjectPhase({ hasLinkedProject: true, phaseHistory });

assert.equal(resolvePhaseCode('Geleverd, wachten op OK'), '03b');
assert.equal(resolvePhaseCode('  geleverd,  wachten op ok '), '03b', 'tolerant voor hoofdletters/spaties');
// oud project (zonder de fase): 03 klaar -> rechtstreeks naar 04, nooit vast in 03b
assert.equal(derive(h(OLD, 3)).currentPhaseCode, '04');
assert.equal(derive(h(OLD, 7)).closed, true);
// nieuw project: 03 klaar -> 03b; 03b klaar -> 04
assert.equal(derive(h(NEW, 3)).currentPhaseCode, '03b');
assert.equal(derive(h(NEW, 4)).currentPhaseCode, '04');
assert.equal(derive(h(NEW, 8)).closed, true);
console.log('OPTIONAL PHASE TESTS OK');
