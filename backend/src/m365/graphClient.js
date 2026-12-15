/**
 * Microsoft Graph (app-only, client credentials) — gedeeld door klantmails en documenten.
 * Omgevingsvariabelen: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET. Nooit in de frontend.
 */
class GraphClient {
  constructor({ tenantId, clientId, clientSecret, fetchImpl } = {}) {
    this.tenantId = tenantId || '';
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    this.fetch = fetchImpl || globalThis.fetch;
    this._token = null;
  }

  get configured() { return !!(this.tenantId && this.clientId && this.clientSecret); }

  async token() {
    if (this._token && this._token.expiresAt > Date.now() + 60000) return this._token.value;
    const res = await this.fetch(`https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId, client_secret: this.clientSecret,
        scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials',
      }).toString(),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw graphError(res.status, `Microsoft-aanmelding mislukt: ${j.error_description || j.error || res.status}`);
    this._token = { value: j.access_token, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    return this._token.value;
  }

  /**
   * JSON-aanvraag naar Graph. path: '/sites/...' of volledige URL. Geeft het JSON-antwoord terug
   * (of null bij 204). Fout -> Error met .status (404, 409, ...) en een begrijpelijke melding.
   */
  async request(method, path, body, { headers = {}, raw = false } = {}) {
    if (!this.configured) throw graphError(503, 'De koppeling met Microsoft 365 is nog niet ingesteld.');
    const url = path.startsWith('https://') ? path : `https://graph.microsoft.com/v1.0${path}`;
    const hadToken = !!this._token;
    const opts = { method, headers: { Authorization: `Bearer ${await this.token()}`, ...headers } };
    if (body !== undefined) {
      if (raw) opts.body = body;
      else { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
    }
    let res;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      res = await this.fetch(url, opts);
      if (res.status !== 429 && res.status !== 503) break;
      const wait = Math.min(Number(res.headers && res.headers.get && res.headers.get('retry-after')) || 2 ** attempt, 10);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
    // net toegekend recht: een token van vóór de toestemming kent het nog niet -> één keer vers token
    if ((res.status === 401 || res.status === 403) && hadToken && !this._retried) {
      this._token = null;
      this._retried = true;
      try { return await this.request(method, path, body, { headers, raw }); } finally { this._retried = false; }
    }
    if (res.status === 204) return null;
    const j = await res.json().catch(() => null);
    if (!res.ok) throw graphError(res.status, (j && j.error && j.error.message) || `Microsoft 365 gaf fout ${res.status}`);
    return j;
  }
}

function graphError(status, message) {
  return Object.assign(new Error(message), { status });
}

module.exports = { GraphClient, graphError };
