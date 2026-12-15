const assert = require('assert');
const { GraphClient } = require('../src/m365/graphClient');
(async () => {
  let tokens = 0; let calls = 0;
  const fetchImpl = async (url, opts) => {
    if (url.includes('oauth2')) { tokens += 1; return { ok: true, status: 200, json: async () => ({ access_token: 't' + tokens, expires_in: 3600 }) }; }
    calls += 1;
    if (opts.headers.Authorization === 'Bearer t1') return { ok: false, status: 403, json: async () => ({ error: { message: 'Access is denied.' } }), headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => ({ ok: 1 }), headers: { get: () => null } };
  };
  const g = new GraphClient({ tenantId: 'a', clientId: 'b', clientSecret: 'c', fetchImpl });
  g._token = { value: 't1', expiresAt: Date.now() + 3e6 }; tokens = 1;
  assert.deepStrictEqual(await g.request('GET', '/x'), { ok: 1 });
  assert.strictEqual(tokens, 2);
  // fresh token that still fails -> error, no loop
  const g2 = new GraphClient({ tenantId: 'a', clientId: 'b', clientSecret: 'c', fetchImpl: async (url) => (url.includes('oauth2') ? { ok: true, status: 200, json: async () => ({ access_token: 'z', expires_in: 3600 }) } : { ok: false, status: 403, json: async () => ({ error: { message: 'nope' } }), headers: { get: () => null } }) });
  await assert.rejects(g2.request('GET', '/x'), /nope/);
  g2._token = { value: 'old', expiresAt: Date.now() + 3e6 };
  await assert.rejects(g2.request('GET', '/x'), /nope/);
  console.log('graph retry OK');
})();
