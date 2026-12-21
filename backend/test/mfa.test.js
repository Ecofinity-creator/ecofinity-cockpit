const assert = require('assert');
const { hotp, verifyTotp, stepAt, base32Encode, base32Decode, otpauthUrl } = require('../src/auth/totp');
const { AuthService, sha256 } = require('../src/auth/authService');
const { MicrosoftLogin, checkIdToken, safeReturn } = require('../src/auth/microsoftLogin');

// RFC 6238 testvector (SHA-1, sleutel "12345678901234567890", T = 59 s -> 94287082, 6 cijfers -> 287082)
const rfcSecret = base32Encode(Buffer.from('12345678901234567890'));
assert.equal(base32Decode(rfcSecret).toString(), '12345678901234567890');
assert.equal(hotp(rfcSecret, 1), '287082');
assert.equal(hotp(rfcSecret, Math.floor(1111111109 / 30)), '081804');
assert.equal(verifyTotp(rfcSecret, '287082', { now: 59000 }), 1);
assert.equal(verifyTotp(rfcSecret, '287 082', { now: 59000 }), 1, 'spaties mogen');
assert.equal(verifyTotp(rfcSecret, '287082', { now: 59000, lastStep: 1 }), null, 'geen hergebruik');
assert.equal(verifyTotp(rfcSecret, '000000', { now: 59000 }), null);
assert.equal(verifyTotp(rfcSecret, 'abc', { now: 59000 }), null);
assert.ok(otpauthUrl('ABC', 'a@b.be').startsWith('otpauth://totp/Ecofinity%20Cockpit%3Aa%40b.be?secret=ABC'));

// mini-database met de MFA-kolommen
function fakePool() {
  const db = { users: [], sessions: [], settings: {} };
  let id = 0;
  const user = (uid) => db.users.find((u) => u.id === uid);
  return { db, query: async (sql, p = []) => {
    if (/SELECT value FROM settings WHERE key = 'mfa_policy'/.test(sql)) return { rows: db.settings.mfa_policy ? [{ value: db.settings.mfa_policy }] : [] };
    if (/INSERT INTO settings/.test(sql)) { db.settings.mfa_policy = JSON.parse(p[0]); return { rows: [] }; }
    if (/SELECT count\(\*\) AS n FROM users/.test(sql)) return { rows: [{ n: db.users.length }] };
    if (/INSERT INTO users/.test(sql)) { const u = { id: ++id, email: p[0], name: p[1], password_hash: p[2], role: p[3], active: true }; db.users.push(u); return { rows: [u] }; }
    if (/SELECT \* FROM users WHERE email/.test(sql)) return { rows: db.users.filter((u) => u.email === p[0]) };
    if (/SELECT \* FROM users WHERE ms_oid/.test(sql)) return { rows: db.users.filter((u) => u.ms_oid === p[0]) };
    if (/SELECT \* FROM users WHERE id/.test(sql)) return { rows: db.users.filter((u) => u.id === p[0]).map((u) => ({ ...u })) };
    if (/INSERT INTO sessions/.test(sql)) { db.sessions.push({ token_hash: p[0], user_id: p[1], method: p[3] }); return { rows: [] }; }
    if (/FROM sessions s JOIN users/.test(sql)) {
      const s = db.sessions.find((x) => x.token_hash === p[0]); const u = s && user(s.user_id);
      return { rows: u && u.active ? [{ ...u, last_seen_at: new Date(), session_method: s.method }] : [] };
    }
    if (/UPDATE users SET totp_secret = \$2, totp_enabled_at/.test(sql)) { Object.assign(user(p[0]), { totp_secret: p[1], totp_enabled_at: new Date(), totp_last_step: p[2], totp_pending: null, recovery_codes: JSON.parse(p[3]) }); return { rows: [] }; }
    if (/UPDATE users SET totp_secret = NULL/.test(sql)) { Object.assign(user(p[0]), { totp_secret: null, totp_enabled_at: null, totp_last_step: null, totp_pending: null, recovery_codes: null }); return { rows: [] }; }
    if (/UPDATE users SET totp_pending/.test(sql)) { user(p[0]).totp_pending = p[1]; return { rows: [] }; }
    if (/UPDATE users SET totp_last_step/.test(sql)) { user(p[0]).totp_last_step = p[1]; return { rows: [] }; }
    if (/UPDATE users SET recovery_codes/.test(sql)) { user(p[0]).recovery_codes = JSON.parse(p[1]); return { rows: [] }; }
    if (/UPDATE users SET ms_oid/.test(sql)) { user(p[0]).ms_oid = p[1]; return { rows: [] }; }
    if (/DELETE FROM sessions WHERE user_id = \$1 AND token_hash <> \$2/.test(sql)) { db.sessions = db.sessions.filter((x) => x.user_id !== p[0] || x.token_hash === p[1]); return { rows: [] }; }
    if (/UPDATE sessions SET method = 'totp'/.test(sql)) { db.sessions.filter((x) => x.token_hash === p[0]).forEach((x) => { x.method = 'totp'; }); return { rows: [] }; }
    if (/DELETE FROM sessions WHERE user_id/.test(sql)) { db.sessions = db.sessions.filter((x) => x.user_id !== p[0]); return { rows: [] }; }
    if (/UPDATE users SET name/.test(sql)) { Object.assign(user(p[0]), { name: p[1], role: p[2], active: p[3], password_hash: p[4] }); return { rows: [] }; }
    return { rows: [] };
  } };
}
const codeFor = (secret) => hotp(secret, stepAt());

(async () => {
  const pool = fakePool();
  const auth = new AuthService({ pool, microsoftEnabled: true });
  const steven = await auth.createUser({ name: 'Steven', email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord', role: 'admin' });
  await auth.createUser({ name: 'Koen', email: 'koen@ecofinity.eu', password: 'koen-wachtwoord', role: 'user' });
  assert.equal((await auth.status()).microsoft, true);

  // zonder MFA: gewone aanmelding
  const s1 = await auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip');
  assert.ok(s1.token);
  const me = await auth.verify(s1.token);
  assert.equal(me.sessionMethod, 'password'); assert.equal(me.mfa, false);
  assert.ok(!('totp_secret' in me), 'geheim nooit naar buiten');

  // beleid aanzetten zonder eigen MFA -> geweigerd
  await assert.rejects(auth.setMfaPolicy({ required: true }, me), /Stel eerst zelf/);

  // zelf de app koppelen
  const setup = await auth.startMfaSetup(me);
  assert.ok(setup.qr.startsWith('data:image/png;base64,')); assert.ok(setup.otpauthUrl.includes(setup.secret));
  await assert.rejects(auth.enableMfa(me, { code: '000000' }, s1.token), /klopt niet/);
  const other = await auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip'); // tweede toestel
  const en = await auth.enableMfa(me, { code: codeFor(setup.secret) }, s1.token);
  assert.equal(en.recoveryCodes.length, 10);
  assert.equal((await auth.verify(s1.token)).sessionMethod, 'totp', 'deze sessie telt nu als MFA');
  assert.equal(await auth.verify(other.token), null, 'andere sessies gestopt');

  // aanmelden vraagt nu een code
  const step1 = await auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip');
  assert.equal(step1.mfaRequired, true); assert.ok(!step1.token);
  await assert.rejects(auth.loginMfa({ ticket: step1.ticket, code: '123456' }, 'ip'), /klopt niet/);
  await assert.rejects(auth.loginMfa({ ticket: 'fout', code: '123456' }, 'ip'), /verlopen/);
  // dezelfde code als bij het koppelen werkt niet opnieuw (hergebruik); een herstelcode wel, maar één keer
  const rc = en.recoveryCodes[0].toUpperCase();
  const s2 = await auth.loginMfa({ ticket: step1.ticket, code: rc }, 'ip');
  assert.ok(s2.token); assert.equal((await auth.verify(s2.token)).sessionMethod, 'totp');
  const step1b = await auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip');
  await assert.rejects(auth.loginMfa({ ticket: step1b.ticket, code: rc }, 'ip'), /klopt niet/, 'herstelcode is verbruikt');
  assert.equal(pool.db.users[0].recovery_codes.length, 9);

  // ticket vervalt na 5 foute codes
  const t5 = await auth.login({ email: 'steven@ecofinity.eu', password: 'een-goed-wachtwoord' }, 'ip5');
  for (let i = 0; i < 4; i += 1) await assert.rejects(auth.loginMfa({ ticket: t5.ticket, code: '111111' }, 'ip5'));
  await assert.rejects(auth.loginMfa({ ticket: t5.ticket, code: '111111' }, 'ip5'), /Meld je opnieuw aan/);
  await assert.rejects(auth.loginMfa({ ticket: t5.ticket, code: '111111' }, 'ip5'), /verlopen/);
  auth._attempts.clear();

  // Koen heeft een gewone wachtwoord-sessie; beleid aan -> die sessie vervalt
  const k1 = await auth.login({ email: 'koen@ecofinity.eu', password: 'koen-wachtwoord' }, 'ipk');
  assert.ok(k1.token);
  await auth.setMfaPolicy({ required: true }, await auth.verify(s2.token));
  assert.equal(await auth.verify(k1.token), null, 'oude sessie zonder MFA geldt niet meer');
  assert.ok(await auth.verify(s2.token), 'MFA-sessie blijft');
  assert.equal((await auth.status()).mfaRequired, true);

  // Koen moet nu eerst koppelen
  const k2 = await auth.login({ email: 'koen@ecofinity.eu', password: 'koen-wachtwoord' }, 'ipk');
  assert.equal(k2.mfaSetup, true); assert.ok(k2.secret && k2.qr && k2.ticket); assert.ok(!k2.token);
  const k3 = await auth.loginMfa({ ticket: k2.ticket, code: codeFor(k2.secret) }, 'ipk');
  assert.ok(k3.token); assert.equal(k3.recoveryCodes.length, 10); assert.equal(k3.user.mfa, true);
  // uitzetten kan niet zolang verplicht
  await assert.rejects(auth.disableMfa(k3.user, { password: 'koen-wachtwoord', code: '000000' }), /verplicht/);

  // beheerder reset Koens MFA -> sessies weg, opnieuw koppelen bij volgende aanmelding
  await auth.updateUser(k3.user.id, { resetMfa: true }, steven);
  assert.equal(await auth.verify(k3.token), null);
  assert.equal((await auth.login({ email: 'koen@ecofinity.eu', password: 'koen-wachtwoord' }, 'ipk')).mfaSetup, true);
  await assert.rejects(auth.updateUser(steven.id, { resetMfa: true }, steven), /eigen tweestapsverificatie/);

  // Microsoft: koppelen op e-mail, daarna op oid; telt als MFA
  const m1 = await auth.loginMicrosoft({ oid: 'oid-steven', email: 'Steven@Ecofinity.eu' });
  assert.equal((await auth.verify(m1.token)).sessionMethod, 'microsoft');
  assert.equal(pool.db.users[0].ms_oid, 'oid-steven');
  await assert.rejects(auth.loginMicrosoft({ oid: 'ander-oid', email: 'steven@ecofinity.eu' }), /ander Microsoft-account/);
  await assert.rejects(auth.loginMicrosoft({ oid: 'x', email: 'onbekend@ecofinity.eu' }), /geen cockpitgebruiker/);
  // gebruiker zonder wachtwoord (enkel Microsoft)
  const isa = await auth.createUser({ name: 'Isabel', email: 'isabel@ecofinity.eu', password: '' });
  assert.ok(isa.id);
  assert.ok((await auth.loginMicrosoft({ oid: 'oid-isa', email: 'isabel@ecofinity.eu' })).token);

  // id_token-controle
  const base = { aud: 'cid', tid: 'tid', iss: 'https://login.microsoftonline.com/tid/v2.0', nonce: 'n', exp: Date.now() / 1000 + 600, oid: 'o', preferred_username: 'A@B.be' };
  assert.deepEqual(checkIdToken(base, { clientId: 'cid', tenantId: 'tid', nonce: 'n' }), { oid: 'o', email: 'a@b.be', name: '' });
  assert.throws(() => checkIdToken({ ...base, aud: 'x' }, { clientId: 'cid', tenantId: 'tid', nonce: 'n' }), /niet voor deze app/);
  assert.throws(() => checkIdToken({ ...base, tid: 'x' }, { clientId: 'cid', tenantId: 'tid', nonce: 'n' }), /Enkel accounts van Ecofinity/);
  assert.throws(() => checkIdToken(base, { clientId: 'cid', tenantId: 'tid', nonce: 'm' }), /hoort niet bij/);
  assert.throws(() => checkIdToken({ ...base, exp: 1 }, { clientId: 'cid', tenantId: 'tid', nonce: 'n' }), /verlopen/);

  // terugkeeradres: enkel eigen origin
  const allowed = ['https://ecofinity-creator.github.io'];
  assert.equal(safeReturn('https://ecofinity-creator.github.io/ecofinity-cockpit/app/?ms_login=oud#/x', allowed), 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/');
  assert.equal(safeReturn('https://evil.example/', allowed), null);
  assert.equal(safeReturn('javascript:alert(1)', allowed), null);

  // volledige Microsoft-flow met nagebootst token-endpoint
  const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
  let lastNonce = null;
  const http = { post: async (url, body) => {
    assert.ok(url.endsWith('/tid/oauth2/v2.0/token'));
    assert.ok(new URLSearchParams(body).get('code_verifier'), 'PKCE');
    return { data: { id_token: jwt({ ...base, nonce: lastNonce, oid: 'oid-steven', preferred_username: 'steven@ecofinity.eu' }) } };
  } };
  const ms = new MicrosoftLogin({ tenantId: 'tid', clientId: 'cid', clientSecret: 's', redirectUri: 'https://api/cb', allowedOrigins: allowed, authService: auth, http });
  assert.throws(() => ms.start('https://evil.example/'), /terugkeeradres/);
  const st = ms.start('https://ecofinity-creator.github.io/ecofinity-cockpit/ecofinity-cockpit.html');
  const q = new URL(st.url).searchParams;
  assert.equal(q.get('code_challenge_method'), 'S256'); assert.equal(q.get('redirect_uri'), 'https://api/cb');
  lastNonce = q.get('nonce');
  const browser = /ecof_ms_state=([^;]+)/.exec(st.cookie)[1];
  const reqWith = (cookie) => ({ get: (h) => (h === 'cookie' ? cookie : undefined) });
  // zonder browsercookie (login-CSRF) -> fout
  const bad = await ms.callback({ state: q.get('state'), code: 'c' }, reqWith(''));
  assert.ok(/ms_error=/.test(bad.redirect));
  const st2 = ms.start('https://ecofinity-creator.github.io/ecofinity-cockpit/ecofinity-cockpit.html');
  const q2 = new URL(st2.url).searchParams; lastNonce = q2.get('nonce');
  const ok = await ms.callback({ state: q2.get('state'), code: 'c' }, reqWith(`a=b; ecof_ms_state=${/ecof_ms_state=([^;]+)/.exec(st2.cookie)[1]}`));
  const code = new URL(ok.redirect).searchParams.get('ms_login');
  assert.ok(code, ok.redirect);
  const ex = ms.exchange(code);
  assert.equal((await auth.verify(ex.token)).email, 'steven@ecofinity.eu');
  assert.throws(() => ms.exchange(code), /verlopen/, 'eenmalig');
  assert.ok(browser);
  // state is eenmalig
  assert.equal((await ms.callback({ state: q2.get('state'), code: 'c' }, reqWith(''))).redirect, null);
  assert.equal(sha256('a').length, 64);

  console.log('MFA TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
