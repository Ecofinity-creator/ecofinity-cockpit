const assert = require('assert');
const ProjectsApi = require('../src/teamleader/projectsApi');
(async () => {
  const mk = (h) => new ProjectsApi({ call: async (a) => h(a), listAll: async () => [] });
  assert.equal(await mk((a) => ({ data: { enabled: true } })).detectModuleVersion(), 'v2');
  assert.equal(await mk((a) => ({ data: { enabled: false } })).detectModuleVersion(), 'legacy');
  assert.equal(await mk((a) => { if (a === 'accounts.projects-v2-status') throw new Error('403'); return { data: [] }; }).detectModuleVersion(), 'v2');
  const api = mk(() => { throw new Error('netwerk'); });
  await assert.rejects(api.detectModuleVersion(), /niets gewist/);
  assert.equal(api._moduleVersion, undefined, 'geen cache bij fout');
  console.log('DETECT TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
