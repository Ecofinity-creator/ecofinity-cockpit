const assert = require('assert');
const { AuthService, hashPassword, verifyPassword, sha256 } = require('../src/auth/authService');
const { buildRequireLogin } = require('../src/auth/authRoutes');

const h = hashPassword('geheimwachtwoord');
assert.ok(verifyPassword('geheimwachtwoord', h)); assert.ok(!verifyPassword('fout', h)); assert.ok(!verifyPassword('x', 'kapot'));

// mini-database
function fakePool() {
  const db = { users: [], sessions: [] };
  let id = 0;
  return { db, query: async (sql, p = []) => {
    if (/SELECT count\(\*\) AS n FROM users WHERE role = 'admin'/.test(sql)) return { rows: [{ n: db.users.filter((u) => u.role === 'admin' && u.active).length }] };
    if (/SELECT count\(\*\) AS n FROM users/.test(sql)) return { rows: [{ n: db.users.length }] };
    if (/INSERT INTO users/.test(sql)) {
      if (db.users.some((u) => u.email === p[0])) throw Object.assign(new Error('dup'), { code: '23505' });
      const u = { id: ++id, email: p[0], name: p[1], password_hash: p[2], role: p[3], active: true }; db.users.push(u); return { rows: [u] };
    }
    if (/SELECT \* FROM users WHERE email/.test(sql)) return { rows: db.users.filter((u) => u.email === p[0]) };
    if (/SELECT \* FROM users WHERE id/.test(sql)) return { rows: db.users.filter((u) => u.id === p[0]) };
    if (/INSERT INTO sessions/.test(sql)) { db.sessions.push({ token_hash: p[0], user_id: p[1], exp: Date.now() + 1e9 }); return { rows: [] }; }
    if (/FROM sessions s JOIN users/.test(sql)) {
      const s = db.sessions.find((x) => x.token_hash === p[0] && x.exp > Date.now());
      const u = s && db.users.find((x) => x.id === s.user_id && x.active);
      return { rows: u ? [{ ...u, last_seen_at: new Date() }] : [] };
    }
    if (/DELETE FROM sessions WHERE token_hash/.test(sql)) { db.sessions = db.sessions.filter((x) => x.token_hash !== p[0]); return { rows: [] }; }
    if (/DELETE FROM sessions WHERE user_id/.test(sql)) { db.sessions = db.sessions.filter((x) => x.user_id !== p[0]); return { rows: [] }; }
    if (/UPDATE users SET name/.test(sql)) { const u = db.users.find((x) => x.id === p[0]); Object.assign(u, { name: p[1], role: p[2], active: p[3], password_hash: p[4], menu_hidden: JSON.parse(p[5]) }); return { rows: [u] }; }
    if (/UPDATE users SET password_hash/.test(sql)) { db.users.find((x) => x.id === p[0]).password_hash = p[1]; return { rows: [] }; }
    return { rows: [] };
  } };
}

(async () => {
  const pool = fakePool();
  const auth = new AuthService({ pool, setupCode: 'installatie-1234' });
  assert.deepEqual(await auth.status(), { setupRequired: true, setupEnabled: true, microsoft: false, mfaRequired: false });
  await assert.rejects(auth.setup({ code: 'fout', name: 'S', email: 'a@b.be', password: 'x'.repeat(12) }, 'ip1'), /Ongeldige installatiecode/);
  await assert.rejects(auth.setup({ code: 'installatie-1234', name: 'S', email: 'a@b.be', password: 'kort' }, 'ip1'), /minstens 10/);
  const s = await auth.setup({ code: 'installatie-1234', name: 'Steven', email: 'Steven@Ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip1');
  assert.equal(s.user.role, 'admin'); assert.equal(s.user.email, 'steven@ecofinity.eu');
  assert.equal(pool.db.sessions[0].token_hash, sha256(s.token), 'enkel hash bewaard');
  await assert.rejects(auth.setup({ code: 'installatie-1234', name: 'X', email: 'x@b.be', password: 'x'.repeat(12) }, 'ip1'), /al een beheerder/);
  assert.equal((await auth.verify(s.token)).name, 'Steven');
  assert.equal(await auth.verify('0'.repeat(64)), null);

  await assert.rejects(auth.login({ email: 'steven@ecofinity.eu', password: 'fout' }, 'ip2'), /klopt niet/);
  const l = await auth.login({ email: ' STEVEN@ecofinity.eu ', password: 'een-goed-wachtwoord' }, 'ip2');
  assert.ok(l.token);
  // laatste beheerder kan niet uitgeschakeld/gedegradeerd worden
  await assert.rejects(auth.updateUser(1, { role: 'user' }, { id: 99 }), /minstens één actieve beheerder/);
  const isa = await auth.createUser({ name: 'Isabel', email: 'isabel@ecofinity.eu', password: 'isabel-wachtwoord' });
  await assert.rejects(auth.createUser({ name: 'Dubbel', email: 'isabel@ecofinity.eu', password: 'x'.repeat(12) }), /bestaat al/);
  const li = await auth.login({ email: 'isabel@ecofinity.eu', password: 'isabel-wachtwoord' }, 'ip3');
  await auth.updateUser(isa.id, { active: false }, { id: 1 });
  assert.equal(await auth.verify(li.token), null, 'uitgeschakeld -> sessie weg');
  await assert.rejects(auth.login({ email: 'isabel@ecofinity.eu', password: 'isabel-wachtwoord' }, 'ip3'), /klopt niet/);
  // rate limit
  for (let i = 0; i < 10; i += 1) await auth.login({ email: 'z@z.be', password: 'x' }, 'ip9').catch(() => {});
  await assert.rejects(auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip9'), /Te veel/);

  // middleware
  const mw = buildRequireLogin(auth, ['https://ecofinity-creator.github.io']);
  const run = (req) => new Promise((resolve) => {
    const res = { headers: {}, set(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b, headers: this.headers }); } };
    const r = { method: 'GET', originalUrl: '/api/cockpit-data', get: (k) => ({ authorization: req.auth, origin: req.origin }[k.toLowerCase()]), ...req };
    mw(r, res, () => resolve({ next: true, user: r.user }));
  });
  let r = await run({ origin: 'https://ecofinity-creator.github.io' });
  assert.equal(r.code, 401); assert.equal(r.headers['Access-Control-Allow-Origin'], 'https://ecofinity-creator.github.io');
  r = await run({ auth: `Bearer ${s.token}` }); assert.equal(r.next, true); assert.equal(r.user.name, 'Steven');
  assert.equal((await run({ method: 'POST', originalUrl: '/admin/sync-now' })).next, true, 'cron blijft werken');
  assert.equal((await run({ originalUrl: '/api/deals/abc-1/teamleader' })).next, true);
  assert.equal((await run({ originalUrl: '/admin/phase-writes' })).code, 401, 'diagnose beschermd');
  const sup = await auth.createUser({ name: 'Sup', email: 'sup@ecofinity.eu', password: 'supervisor-pw-1', role: 'supervisor' });
  const ls = await auth.login({ email: 'sup@ecofinity.eu', password: 'supervisor-pw-1' }, 'ip5');
  assert.equal(sup.role, 'supervisor');
  assert.equal((await run({ originalUrl: '/admin/phase-writes', auth: `Bearer ${ls.token}` })).code, 403, 'diagnose enkel beheerder');
  assert.equal((await run({ originalUrl: '/api/cockpit-data', auth: `Bearer ${ls.token}` })).next, true);
  assert.equal((await run({ originalUrl: '/admin/phase-writes', auth: `Bearer ${s.token}` })).next, true, 'beheerder mag');
  await assert.rejects(auth.createUser({ name: 'X', email: 'x2@e.be', password: 'x'.repeat(12), role: 'baas' }), /Ongeldige rol/);
  // menu per gebruiker
  assert.deepEqual(sup.menuHidden, [], 'standaard alles zichtbaar');
  assert.deepEqual((await auth.updateUser(sup.id, { menuHidden: ['quotes', 'settings', 'quotes'] }, { id: 1 })).menuHidden, ['quotes', 'settings']);
  assert.deepEqual((await auth.updateUser(sup.id, { name: 'Sup 2' }, { id: 1 })).menuHidden, ['quotes', 'settings'], 'andere wijziging laat menu staan');
  assert.deepEqual((await auth.verify(ls.token)).menuHidden, ['quotes', 'settings'], 'blijft aangemeld en krijgt nieuw menu');
  assert.deepEqual((await auth.updateUser(1, { menuHidden: ['settings', 'finance'] }, { id: 1 })).menuHidden, ['finance'], 'beheerder houdt Instellingen');
  await assert.rejects(auth.updateUser(sup.id, { menuHidden: 'quotes' }, { id: 1 }), /Ongeldige menukeuze/);
  await assert.rejects(auth.updateUser(sup.id, { menuHidden: ['<b>'] }, { id: 1 }), /Ongeldige menukeuze/);
  // geen gebruikers -> nog open (overgang)
  const open = buildRequireLogin(new AuthService({ pool: fakePool() }), []);
  assert.equal(await new Promise((res) => open({ method: 'GET', originalUrl: '/api/x', get: () => undefined }, {}, () => res(true))), true);
  console.log('AUTH TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
