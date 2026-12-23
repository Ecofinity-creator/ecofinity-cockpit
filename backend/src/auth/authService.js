const crypto = require('crypto');
const QRCode = require('qrcode');
const { newSecret, verifyTotp, otpauthUrl } = require('./totp');

/**
 * Aanmelden op de cockpit: gebruikers met e-mail + wachtwoord (scrypt), sessies met een willekeurig
 * token (enkel de SHA-256-hash staat in de database).
 *
 * Tweestapsverificatie (MFA):
 *  - authenticator-code (TOTP) na het wachtwoord, met eenmalige herstelcodes;
 *  - of aanmelden met Microsoft (Entra ID), waar Microsoft zelf de MFA afdwingt.
 * Elke sessie onthoudt hoe ze gestart is (password / totp / microsoft). Staat "MFA verplicht" aan,
 * dan gelden enkel sessies met totp of microsoft; oude wachtwoord-sessies vallen dan weg.
 */
const SESSION_DAYS = 30;
const MIN_PASSWORD = 10;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const MFA_METHODS = ['totp', 'microsoft'];
const TICKET_MS = 10 * 60 * 1000;
const normRecovery = (c) => String(c || '').toLowerCase().replace(/[^0-9a-f]/g, '');
function newRecoveryCodes() {
  return Array.from({ length: 10 }, () => { const h = crypto.randomBytes(4).toString('hex'); return `${h.slice(0, 4)}-${h.slice(4)}`; });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(String(password), salt, expected.length, { N: 16384, r: 8, p: 1 });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const err = (status, message) => Object.assign(new Error(message), { status });

function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) throw err(400, `Het wachtwoord moet minstens ${MIN_PASSWORD} tekens lang zijn.`);
  if (pw.length > 200) throw err(400, 'Het wachtwoord is te lang.');
}

/** Lijst met verborgen menu-items nakijken (sleutels van het cockpitmenu). */
function cleanMenuHidden(v) {
  if (!Array.isArray(v) || v.length > 80 || v.some((k) => typeof k !== 'string' || !/^[a-z]{2,24}$/.test(k))) throw err(400, 'Ongeldige menukeuze.');
  return [...new Set(v)];
}
/** Een beheerder houdt altijd Instellingen: anders kan niemand het menu nog aanpassen. */
const effectiveHidden = (list, role) => (Array.isArray(list) ? list : []).filter((k) => !(role === 'admin' && k === 'settings'));

class AuthService {
  constructor({ pool, setupCode = '', microsoftEnabled = false }) {
    this.pool = pool;
    this.setupCode = setupCode;
    this.microsoftEnabled = !!microsoftEnabled;
    this._attempts = new Map(); // sleutel -> [tijdstippen]
    this._userCount = null;
    this._tickets = new Map(); // sha256(ticket) -> { userId, mode: 'code'|'setup', secret?, exp, tries }
    this._policy = null; // { required, at }
  }

  /** MFA-beleid (settings 'mfa_policy'), 60 s in het geheugen. */
  async mfaPolicy() {
    if (this._policy && Date.now() - this._policy.at < 60000) return this._policy.value;
    let value = { required: false };
    try {
      const r = (await this.pool.query("SELECT value FROM settings WHERE key = 'mfa_policy'")).rows[0];
      if (r && r.value && typeof r.value === 'object') value = { required: !!r.value.required };
    } catch (e) { /* tabel ontbreekt (test) */ }
    this._policy = { value, at: Date.now() };
    return value;
  }

  /** Beleid wijzigen. Aanzetten mag enkel vanuit een sessie die zelf al MFA heeft (anders sluit je jezelf buiten). */
  async setMfaPolicy({ required }, actor) {
    if (required && !MFA_METHODS.includes(actor && actor.sessionMethod)) {
      throw err(400, 'Stel eerst zelf een authenticator-app in of meld je aan met Microsoft, en zet het daarna verplicht.');
    }
    const value = { required: !!required };
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES ('mfa_policy', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)]);
    this._policy = { value, at: Date.now() };
    return value;
  }

  /** Max. 10 mislukte pogingen per 15 min per IP en per e-mailadres. */
  _limited(key) {
    const now = Date.now();
    const list = (this._attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
    this._attempts.set(key, list);
    return list.length >= 10;
  }
  _fail(key) { this._attempts.set(key, [...(this._attempts.get(key) || []), Date.now()]); }

  async userCount() {
    if (this._userCount && this._userCount > 0) return this._userCount;
    this._userCount = Number((await this.pool.query('SELECT count(*) AS n FROM users')).rows[0].n);
    return this._userCount;
  }

  async status() {
    const n = await this.userCount();
    return { setupRequired: n === 0, setupEnabled: n === 0 && this.setupCode.length >= 8,
      microsoft: this.microsoftEnabled, mfaRequired: (await this.mfaPolicy()).required };
  }

  static publicUser(u) {
    return u ? { id: u.id, email: u.email, name: u.name, role: u.role, active: u.active, lastLoginAt: u.last_login_at || null,
      mfa: !!u.totp_enabled_at, microsoft: !!u.ms_oid, menuHidden: effectiveHidden(u.menu_hidden, u.role) } : null;
  }

  async _newSession(userId, method = 'password') {
    const token = crypto.randomBytes(32).toString('hex');
    await this.pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at, method) VALUES ($1, $2, now() + make_interval(days => $3::int), $4)`,
      [sha256(token), userId, SESSION_DAYS, method]);
    await this.pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
    return token;
  }

  /** Eerste beheerder aanmaken: enkel zolang er nog geen gebruikers zijn, met de SETUP_CODE uit Render. */
  async setup({ code, name, email, password }, ip) {
    const st = await this.status();
    if (!st.setupRequired) throw err(409, 'Er bestaat al een beheerder. Meld je aan.');
    if (!st.setupEnabled) throw err(403, 'Stel eerst SETUP_CODE in bij de server (Render → Environment).');
    if (this._limited(`setup:${ip}`)) throw err(429, 'Te veel pogingen. Probeer het over 15 minuten opnieuw.');
    const a = Buffer.from(String(code || '')); const b = Buffer.from(this.setupCode);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { this._fail(`setup:${ip}`); throw err(403, 'Ongeldige installatiecode.'); }
    checkPassword(password);
    const user = await this.createUser({ name, email, password, role: 'admin' });
    return { token: await this._newSession(user.id), user };
  }

  async login({ email, password }, ip) {
    const mail = String(email || '').trim().toLowerCase();
    if (this._limited(`ip:${ip}`) || this._limited(`mail:${mail}`)) throw err(429, 'Te veel mislukte pogingen. Probeer het over 15 minuten opnieuw.');
    const u = (await this.pool.query('SELECT * FROM users WHERE email = $1', [mail])).rows[0];
    // ook zonder gebruiker een hash berekenen (geen timingverschil)
    const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, hashPassword('x')), false);
    if (!ok || !u.active) {
      this._fail(`ip:${ip}`); this._fail(`mail:${mail}`);
      throw err(401, 'E-mailadres of wachtwoord klopt niet.');
    }
    const policy = await this.mfaPolicy();
    if (u.totp_enabled_at) return { mfaRequired: true, ticket: this._newTicket({ userId: u.id, mode: 'code' }) };
    if (policy.required) {
      // MFA verplicht maar nog niet ingesteld: eerst de authenticator-app koppelen, pas dan een sessie
      const secret = newSecret();
      const ticket = this._newTicket({ userId: u.id, mode: 'setup', secret });
      return { mfaSetup: true, ticket, ...(await AuthService.setupInfo(secret, u.email)) };
    }
    return { token: await this._newSession(u.id, 'password'), user: AuthService.publicUser(u) };
  }

  static async setupInfo(secret, email) {
    const url = otpauthUrl(secret, email);
    return { secret, otpauthUrl: url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  }

  _newTicket(data) {
    const now = Date.now();
    for (const [k, v] of this._tickets) if (v.exp < now) this._tickets.delete(k);
    const ticket = crypto.randomBytes(24).toString('hex');
    this._tickets.set(sha256(ticket), { ...data, exp: now + TICKET_MS, tries: 0 });
    return ticket;
  }

  /** Tweede stap na het wachtwoord: code uit de app (of herstelcode), of de eerste code bij het koppelen. */
  async loginMfa({ ticket, code }, ip) {
    const key = sha256(String(ticket || ''));
    const t = this._tickets.get(key);
    if (!t || t.exp < Date.now()) { this._tickets.delete(key); throw err(401, 'De aanmelding is verlopen. Meld je opnieuw aan.'); }
    if (this._limited(`mfa:${t.userId}`) || this._limited(`ip:${ip}`)) throw err(429, 'Te veel foute codes. Probeer het over 15 minuten opnieuw.');
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [t.userId])).rows[0];
    if (!u || !u.active) { this._tickets.delete(key); throw err(401, 'E-mailadres of wachtwoord klopt niet.'); }
    let recoveryCodes = null;
    let ok = false;
    if (t.mode === 'setup') {
      const step = verifyTotp(t.secret, code);
      if (step != null) { recoveryCodes = await this._activateTotp(u.id, t.secret, step); ok = true; }
    } else {
      ok = !!(await this._checkSecondFactor(u, code));
    }
    if (!ok) {
      this._fail(`mfa:${t.userId}`); t.tries += 1;
      if (t.tries >= 5) { this._tickets.delete(key); throw err(401, 'Te veel foute codes. Meld je opnieuw aan.'); }
      throw err(401, 'Die code klopt niet. Kijk of de tijd op je gsm juist staat en probeer de nieuwste code.');
    }
    this._tickets.delete(key);
    const fresh = (await this.pool.query('SELECT * FROM users WHERE id = $1', [u.id])).rows[0] || u;
    return { token: await this._newSession(u.id, 'totp'), user: AuthService.publicUser(fresh), ...(recoveryCodes ? { recoveryCodes } : {}) };
  }

  /** TOTP-code of herstelcode controleren (en verbruiken). */
  async _checkSecondFactor(u, code) {
    if (!u.totp_secret) return null;
    const step = verifyTotp(u.totp_secret, code, { lastStep: u.totp_last_step });
    if (step != null) {
      await this.pool.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [u.id, step]);
      return 'totp';
    }
    const n = normRecovery(code);
    const list = Array.isArray(u.recovery_codes) ? u.recovery_codes : [];
    if (n.length === 8 && list.includes(sha256(n))) {
      await this.pool.query('UPDATE users SET recovery_codes = $2::jsonb WHERE id = $1', [u.id, JSON.stringify(list.filter((h) => h !== sha256(n)))]);
      return 'recovery';
    }
    return null;
  }

  async _activateTotp(userId, secret, step) {
    const codes = newRecoveryCodes();
    await this.pool.query(
      `UPDATE users SET totp_secret = $2, totp_enabled_at = now(), totp_last_step = $3, totp_pending = NULL, recovery_codes = $4::jsonb WHERE id = $1`,
      [userId, secret, step, JSON.stringify(codes.map((c) => sha256(normRecovery(c))))]);
    return codes;
  }

  /** Aangemeld: authenticator-app koppelen (stap 1: QR tonen). */
  async startMfaSetup(user) {
    const secret = newSecret();
    await this.pool.query('UPDATE users SET totp_pending = $2 WHERE id = $1', [user.id, secret]);
    return AuthService.setupInfo(secret, user.email);
  }

  /** Stap 2: eerste code bevestigen. Andere sessies van deze gebruiker stoppen; deze sessie telt nu als MFA. */
  async enableMfa(user, { code }, token) {
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [user.id])).rows[0];
    if (!u || !u.totp_pending) throw err(400, 'Start eerst opnieuw met "Authenticator-app instellen".');
    const step = verifyTotp(u.totp_pending, code);
    if (step == null) throw err(400, 'Die code klopt niet. Probeer de nieuwste code uit de app.');
    const recoveryCodes = await this._activateTotp(u.id, u.totp_pending, step);
    await this.pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [u.id, sha256(token || '')]);
    await this.pool.query("UPDATE sessions SET method = 'totp' WHERE token_hash = $1", [sha256(token || '')]);
    return { recoveryCodes };
  }

  /** Zelf uitzetten (enkel als MFA niet verplicht is): wachtwoord + geldige code. */
  async disableMfa(user, { password, code }) {
    if ((await this.mfaPolicy()).required) throw err(400, 'Tweestapsverificatie is verplicht en kan niet uitgezet worden.');
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [user.id])).rows[0];
    if (!u || !verifyPassword(password, u.password_hash)) throw err(400, 'Je wachtwoord klopt niet.');
    if (!(await this._checkSecondFactor(u, code))) throw err(400, 'Die code klopt niet.');
    await this._clearTotp(u.id);
  }

  async _clearTotp(userId) {
    await this.pool.query(
      'UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, totp_pending = NULL, recovery_codes = NULL WHERE id = $1', [userId]);
  }

  /** Na een geslaagde Microsoft-aanmelding (zie microsoftLogin.js): koppelen op oid, anders op e-mailadres. */
  async loginMicrosoft({ oid, email }) {
    const mail = String(email || '').trim().toLowerCase();
    if (!oid) throw err(401, 'Microsoft gaf geen account-id terug.');
    let u = (await this.pool.query('SELECT * FROM users WHERE ms_oid = $1', [oid])).rows[0];
    if (!u && mail) {
      u = (await this.pool.query('SELECT * FROM users WHERE email = $1', [mail])).rows[0];
      if (u && u.ms_oid && u.ms_oid !== oid) throw err(403, 'Deze cockpitgebruiker is al aan een ander Microsoft-account gekoppeld.');
      if (u) await this.pool.query('UPDATE users SET ms_oid = $2 WHERE id = $1', [u.id, oid]);
    }
    if (!u) throw err(403, `Er is geen cockpitgebruiker met het e-mailadres ${mail || '(onbekend)'}. Vraag de beheerder om je toe te voegen.`);
    if (!u.active) throw err(403, 'Je cockpitaccount is uitgeschakeld.');
    return { token: await this._newSession(u.id, 'microsoft'), user: AuthService.publicUser({ ...u, ms_oid: oid }) };
  }

  async logout(token) {
    if (token) await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  }

  /** Token -> gebruiker (of null). Verlengt de sessie hoogstens één keer per dag. */
  async verify(token) {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const r = (await this.pool.query(
      `SELECT u.*, s.last_seen_at, s.method AS session_method FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha256(token)])).rows[0];
    if (!r) return null;
    const method = r.session_method || 'password';
    // MFA verplicht: sessies zonder tweede factor (ook van vóór het aanzetten) gelden niet meer
    if ((await this.mfaPolicy()).required && !MFA_METHODS.includes(method)) return null;
    if (!r.last_seen_at || Date.now() - new Date(r.last_seen_at).getTime() > 86400000) {
      await this.pool.query(
        `UPDATE sessions SET last_seen_at = now(), expires_at = now() + make_interval(days => $2::int) WHERE token_hash = $1`,
        [sha256(token), SESSION_DAYS]);
    }
    return { ...AuthService.publicUser(r), sessionMethod: method };
  }

  async createUser({ name, email, password, role = 'user' }) {
    const mail = String(email || '').trim().toLowerCase();
    const nm = String(name || '').trim().slice(0, 80);
    if (!EMAIL_RE.test(mail)) throw err(400, 'Ongeldig e-mailadres.');
    if (!nm) throw err(400, 'Naam is verplicht.');
    if (!['admin', 'supervisor', 'user'].includes(role)) throw err(400, 'Ongeldige rol.');
    // zonder wachtwoord: enkel aanmelden met Microsoft (onbruikbaar willekeurig wachtwoord)
    const pw = password == null || password === '' ? crypto.randomBytes(32).toString('hex') : password;
    checkPassword(pw);
    try {
      const r = await this.pool.query(
        'INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING *', [mail, nm, hashPassword(pw), role]);
      this._userCount = null;
      return AuthService.publicUser(r.rows[0]);
    } catch (e) {
      if (e.code === '23505') throw err(409, 'Er bestaat al een gebruiker met dit e-mailadres.');
      throw e;
    }
  }

  async listUsers() {
    return (await this.pool.query('SELECT * FROM users ORDER BY active DESC, name')).rows.map(AuthService.publicUser);
  }

  /** Beheer: naam, rol, actief, nieuw wachtwoord. Laatste actieve beheerder blijft altijd beheerder. */
  async updateUser(id, { name, role, active, password, resetMfa, menuHidden }, actor) {
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
    if (!u) throw err(404, 'Gebruiker niet gevonden.');
    const next = {
      name: name != null ? String(name).trim().slice(0, 80) || u.name : u.name,
      role: role != null ? role : u.role,
      active: active != null ? !!active : u.active,
    };
    if (!['admin', 'supervisor', 'user'].includes(next.role)) throw err(400, 'Ongeldige rol.');
    if (u.role === 'admin' && u.active && (next.role !== 'admin' || !next.active)) {
      const admins = Number((await this.pool.query("SELECT count(*) AS n FROM users WHERE role = 'admin' AND active")).rows[0].n);
      if (admins <= 1) throw err(400, 'Er moet minstens één actieve beheerder blijven.');
    }
    if (actor && actor.id === u.id && !next.active) throw err(400, 'Je kan jezelf niet uitschakelen.');
    const hidden = menuHidden != null ? cleanMenuHidden(menuHidden) : (u.menu_hidden || []);
    let hash = u.password_hash;
    if (password != null && password !== '') { checkPassword(password); hash = hashPassword(password); }
    const saved = (await this.pool.query('UPDATE users SET name = $2, role = $3, active = $4, password_hash = $5, menu_hidden = $6::jsonb WHERE id = $1 RETURNING *',
      [id, next.name, next.role, next.active, hash, JSON.stringify(hidden)])).rows[0];
    // uitgeschakeld of nieuw wachtwoord: bestaande sessies van die gebruiker beëindigen
    if (resetMfa) {
      if ((await this.mfaPolicy()).required && actor && actor.id === u.id) throw err(400, 'Je eigen tweestapsverificatie kan je niet resetten terwijl ze verplicht is.');
      await this._clearTotp(id);
    }
    if (!next.active || hash !== u.password_hash || resetMfa) await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    return AuthService.publicUser(resetMfa ? (await this.pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0] : saved);
  }

  async changeOwnPassword(user, { current, password }) {
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [user.id])).rows[0];
    if (!u || !verifyPassword(current, u.password_hash)) throw err(400, 'Je huidige wachtwoord klopt niet.');
    checkPassword(password);
    await this.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [u.id, hashPassword(password)]);
  }
}

module.exports = { AuthService, hashPassword, verifyPassword, sha256 };
