const crypto = require('crypto');
const axios = require('axios');

/**
 * Aanmelden met Microsoft (Entra ID, OpenID Connect, authorization code + PKCE) met dezelfde
 * Entra-app als de klantmails. Microsoft dwingt de MFA af (security defaults / voorwaardelijke toegang).
 *
 * Verloop:
 *   cockpit/app → GET  /api/auth/microsoft/start?return=<adres>
 *               → login.microsoftonline.com (aanmelden + MFA)
 *               → GET  /api/auth/microsoft/callback?code&state   (code inwisselen, id_token controleren)
 *               → terug naar <adres>?ms_login=<eenmalige code>  (60 s geldig, nooit het sessietoken in de URL)
 *   cockpit/app → POST /api/auth/microsoft/exchange { code } → { token, user }
 *
 * Het id_token komt rechtstreeks van Microsofts token-endpoint (TLS, met client secret), dus volstaat het om
 * aud/iss/tid/nonce/exp te controleren (OpenID Connect Core 3.1.3.7).
 */
const FLOW_MS = 10 * 60 * 1000;
const CODE_MS = 60 * 1000;
const COOKIE = 'ecof_ms_state';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function decodeJwtPayload(jwt) {
  const part = String(jwt || '').split('.')[1];
  if (!part) throw new Error('Geen id_token ontvangen.');
  return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

/** Controle van het id_token (los te testen). */
function checkIdToken(claims, { clientId, tenantId, nonce, now = Date.now() }) {
  if (!claims || claims.aud !== clientId) throw new Error('Het Microsoft-antwoord is niet voor deze app bestemd.');
  if (claims.tid !== tenantId) throw new Error('Enkel accounts van Ecofinity kunnen zich aanmelden.');
  if (claims.iss !== `https://login.microsoftonline.com/${tenantId}/v2.0`) throw new Error('Onverwachte uitgever van het Microsoft-antwoord.');
  if (!nonce || claims.nonce !== nonce) throw new Error('Het Microsoft-antwoord hoort niet bij deze aanmelding.');
  if (!claims.exp || claims.exp * 1000 < now - 60000) throw new Error('Het Microsoft-antwoord is verlopen.');
  const email = String(claims.email || claims.preferred_username || claims.upn || '').trim().toLowerCase();
  return { oid: claims.oid, email, name: claims.name || '' };
}

/** Enkel terugsturen naar de eigen cockpit/app (geen open redirect). */
function safeReturn(raw, allowedOrigins) {
  try {
    const u = new URL(String(raw || ''));
    if (!allowedOrigins.includes(u.origin)) return null;
    u.hash = ''; u.searchParams.delete('ms_login'); u.searchParams.delete('ms_error');
    return u.toString();
  } catch (e) { return null; }
}

function withParam(url, key, value) {
  const u = new URL(url); u.searchParams.set(key, value); return u.toString();
}

function readCookie(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.get('cookie') || '');
  return m ? decodeURIComponent(m[1]) : null;
}

class MicrosoftLogin {
  constructor({ tenantId, clientId, clientSecret, redirectUri, allowedOrigins, authService, http = axios }) {
    Object.assign(this, { tenantId, clientId, clientSecret, redirectUri, allowedOrigins, authService, http });
    this._flows = new Map(); // state -> { nonce, verifier, returnTo, browser, exp }
    this._codes = new Map(); // sha256(code) -> { token, user, exp }
  }

  static enabled(env, mail) {
    return String(env.MS_LOGIN || '').toLowerCase() === 'on' && !!(mail.tenantId && mail.clientId && mail.clientSecret);
  }

  _sweep() {
    const now = Date.now();
    for (const [k, v] of this._flows) if (v.exp < now) this._flows.delete(k);
    for (const [k, v] of this._codes) if (v.exp < now) this._codes.delete(k);
  }

  /** Geeft { url, cookie } terug; de cookie bindt de aanmelding aan deze browser (tegen login-CSRF). */
  start(returnRaw) {
    this._sweep();
    const returnTo = safeReturn(returnRaw, this.allowedOrigins);
    if (!returnTo) throw Object.assign(new Error('Ongeldig terugkeeradres.'), { status: 400 });
    const state = b64url(crypto.randomBytes(24));
    const nonce = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const browser = b64url(crypto.randomBytes(24));
    this._flows.set(state, { nonce, verifier, returnTo, browser: sha256(browser), exp: Date.now() + FLOW_MS });
    const q = new URLSearchParams({
      client_id: this.clientId, response_type: 'code', redirect_uri: this.redirectUri, response_mode: 'query',
      scope: 'openid profile email', state, nonce, prompt: 'select_account',
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    });
    return {
      url: `https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/authorize?${q}`,
      cookie: `${COOKIE}=${browser}; Path=/api/auth/microsoft; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
    };
  }

  /** Callback van Microsoft → adres om naar terug te sturen (met ms_login of ms_error). */
  async callback(query, req) {
    const flow = this._flows.get(String(query.state || ''));
    if (flow) this._flows.delete(String(query.state));
    if (!flow || flow.exp < Date.now()) return { redirect: null, error: 'De aanmelding met Microsoft is verlopen. Probeer opnieuw.' };
    const fail = (msg) => ({ redirect: withParam(flow.returnTo, 'ms_error', msg) });
    const browser = readCookie(req, COOKIE);
    if (!browser || sha256(browser) !== flow.browser) return fail('Start de aanmelding met Microsoft opnieuw in dezelfde browser.');
    if (query.error) return fail(query.error === 'access_denied' ? 'Aanmelden met Microsoft werd geannuleerd.' : `Microsoft: ${String(query.error_description || query.error).slice(0, 200)}`);
    try {
      const form = new URLSearchParams({
        client_id: this.clientId, client_secret: this.clientSecret, grant_type: 'authorization_code',
        code: String(query.code || ''), redirect_uri: this.redirectUri, code_verifier: flow.verifier, scope: 'openid profile email',
      });
      const r = await this.http.post(`https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`, form.toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 });
      const who = checkIdToken(decodeJwtPayload(r.data && r.data.id_token), { clientId: this.clientId, tenantId: this.tenantId, nonce: flow.nonce });
      const session = await this.authService.loginMicrosoft(who);
      const code = b64url(crypto.randomBytes(24));
      this._codes.set(sha256(code), { ...session, exp: Date.now() + CODE_MS });
      return { redirect: withParam(flow.returnTo, 'ms_login', code) };
    } catch (e) {
      const msg = e.response ? 'Microsoft weigerde de aanmelding (controleer de redirect-URI in Entra).' : e.message;
      console.warn('[auth] Microsoft-aanmelding mislukt:', e.response ? e.response.status : '', e.response ? '' : e.message);
      return fail(msg);
    }
  }

  exchange(code) {
    this._sweep();
    const key = sha256(String(code || ''));
    const hit = this._codes.get(key);
    this._codes.delete(key);
    if (!hit || hit.exp < Date.now()) throw Object.assign(new Error('Deze aanmelding is verlopen. Probeer opnieuw.'), { status: 401 });
    return { token: hit.token, user: hit.user };
  }
}

module.exports = { MicrosoftLogin, checkIdToken, safeReturn, decodeJwtPayload, COOKIE };
