const crypto = require('crypto');

/**
 * Aanmelden op de cockpit: gebruikers met e-mail + wachtwoord (scrypt), sessies met een willekeurig
 * token (enkel de SHA-256-hash staat in de database). Geen externe afhankelijkheden.
 */
const SESSION_DAYS = 30;
const MIN_PASSWORD = 10;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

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
  constructor({ pool, setupCode = '' }) {
    this.pool = pool;
    this.setupCode = setupCode;
    this._attempts = new Map(); // sleutel -> [tijdstippen]
    this._userCount = null;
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
    return { setupRequired: n === 0, setupEnabled: n === 0 && this.setupCode.length >= 8 };
  }

  static publicUser(u) {
    return u ? { id: u.id, email: u.email, name: u.name, role: u.role, active: u.active, lastLoginAt: u.last_login_at || null,
      menuHidden: effectiveHidden(u.menu_hidden, u.role) } : null;
  }

  async _newSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    await this.pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3::int))`,
      [sha256(token), userId, SESSION_DAYS]);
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
    return { token: await this._newSession(u.id), user: AuthService.publicUser(u) };
  }

  async logout(token) {
    if (token) await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  }

  /** Token -> gebruiker (of null). Verlengt de sessie hoogstens één keer per dag. */
  async verify(token) {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const r = (await this.pool.query(
      `SELECT u.*, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha256(token)])).rows[0];
    if (!r) return null;
    if (!r.last_seen_at || Date.now() - new Date(r.last_seen_at).getTime() > 86400000) {
      await this.pool.query(
        `UPDATE sessions SET last_seen_at = now(), expires_at = now() + make_interval(days => $2::int) WHERE token_hash = $1`,
        [sha256(token), SESSION_DAYS]);
    }
    return AuthService.publicUser(r);
  }

  async createUser({ name, email, password, role = 'user' }) {
    const mail = String(email || '').trim().toLowerCase();
    const nm = String(name || '').trim().slice(0, 80);
    if (!EMAIL_RE.test(mail)) throw err(400, 'Ongeldig e-mailadres.');
    if (!nm) throw err(400, 'Naam is verplicht.');
    if (!['admin', 'supervisor', 'user'].includes(role)) throw err(400, 'Ongeldige rol.');
    checkPassword(password);
    try {
      const r = await this.pool.query(
        'INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING *', [mail, nm, hashPassword(password), role]);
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
  async updateUser(id, { name, role, active, password, menuHidden }, actor) {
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
    if (!next.active || hash !== u.password_hash) await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    return AuthService.publicUser(saved);
  }

  async changeOwnPassword(user, { current, password }) {
    const u = (await this.pool.query('SELECT * FROM users WHERE id = $1', [user.id])).rows[0];
    if (!u || !verifyPassword(current, u.password_hash)) throw err(400, 'Je huidige wachtwoord klopt niet.');
    checkPassword(password);
    await this.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [u.id, hashPassword(password)]);
  }
}

module.exports = { AuthService, hashPassword, verifyPassword, sha256 };
