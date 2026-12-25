/**
 * Mails versturen via Microsoft 365 (Microsoft Graph, app-only).
 *
 * Nodig (Render-omgevingsvariabelen, nooit in de frontend):
 *   MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET  — Entra ID-app met de toepassingsmachtiging Mail.Send
 *   MAIL_FROM                                     — afzender, standaard info@ecofinity.eu
 * De mail komt in "Verzonden items" van die mailbox (saveToSentItems).
 */
class GraphMailer {
  constructor({ tenantId, clientId, clientSecret, from, fetchImpl } = {}) {
    this.tenantId = tenantId || '';
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    this.from = from || 'info@ecofinity.eu';
    this.fetch = fetchImpl || globalThis.fetch;
    this._token = null;
  }

  get configured() { return !!(this.tenantId && this.clientId && this.clientSecret && this.from); }

  async _getToken() {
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
    if (!res.ok || !j.access_token) throw new Error(`Microsoft-aanmelding mislukt: ${j.error_description || j.error || res.status}`);
    this._token = { value: j.access_token, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    return this._token.value;
  }

  /** to/bcc: arrays van e-mailadressen. html: inhoud. attachments: [{name, contentType, contentBytes, contentId?, isInline?}] */
  /** inReplyTo: Message-ID van de mail waarop dit een antwoord is (zelfde gesprek bij de ontvanger). replyTo: ander antwoordadres. */
  async send({ to, cc = [], bcc = [], subject, html, attachments = [], inReplyTo = null, replyTo = null }) {
    if (!this.configured) throw new Error('Mailen is nog niet ingesteld (Microsoft 365-koppeling ontbreekt).');
    const token = await this._getToken();
    const addr = (a) => ({ emailAddress: { address: a } });
    const res = await this.fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.from)}/sendMail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: 'HTML', content: html },
          // herkenning in de Exchange-mailregel (sluiting): cockpitmails hebben de melding al in de handtekening
          internetMessageHeaders: [{ name: 'X-Ecofinity-Cockpit', value: '1' }],
          toRecipients: to.map(addr),
          ...(replyTo ? { replyTo: [addr(replyTo)] } : {}),
          // Graph laat In-Reply-To/References niet toe als gewone header, wel als MAPI-eigenschap
          ...(inReplyTo ? { singleValueExtendedProperties: [{ id: 'String 0x1042', value: inReplyTo }, { id: 'String 0x1039', value: inReplyTo }] } : {}),
          ...(cc.length ? { ccRecipients: cc.map(addr) } : {}),
          ...(bcc.length ? { bccRecipients: bcc.map(addr) } : {}),
          ...(attachments.length ? { attachments: attachments.map((a) => ({ '@odata.type': '#microsoft.graph.fileAttachment', ...a })) } : {}),
        },
        saveToSentItems: true,
      }),
    });
    if (res.status !== 202 && !res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(`Microsoft 365 weigerde de mail: ${(j.error && j.error.message) || res.status}`);
    }
    return { sent: true };
  }
}

module.exports = GraphMailer;
