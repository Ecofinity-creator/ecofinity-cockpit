/**
 * WhatsApp Business: enkel goedgekeurde berichtsjablonen versturen.
 *
 * Twee manieren van koppelen (instellen via Render):
 *  - Telnyx (voorkeur): TELNYX_API_KEY, optioneel TELNYX_WHATSAPP_FROM (standaard +3255495865).
 *    Het nummer blijft daarbij ook in de WhatsApp Business-app op de gsm werken ("coexistence").
 *    Antwoorden van klanten komen binnen op /webhooks/telnyx-whatsapp (zie webhooks/telnyxWhatsapp.js).
 *  - Rechtstreeks via Meta (Cloud API): WHATSAPP_TOKEN en WHATSAPP_PHONE_NUMBER_ID.
 */
const axios = require('axios');

const TELNYX = 'https://api.telnyx.com/v2';

/**
 * Standaardtekst van de herinnering. Velden zoals bij de klantmails: {aanspreking}, {datum}, {uur}.
 * Meta weigert een sjabloon dat begint of eindigt met een veld.
 */
const DEFAULT_REMINDER_TEXT = 'Herinnering van Ecofinity\n\n{aanspreking}, we komen morgen, {datum}, {uur} langs zoals afgesproken.\n\nTot dan!';
const REMINDER_FIELDS = { aanspreking: 'Beste Steven', datum: 'maandag 14/12/2026', uur: 'van 8:00 tot 12:00', techniekers: 'Koen en Miel', afspraak: 'plaatsing warmtepomp' };

const errText = (err) => {
  const d = err.response && err.response.data;
  if (d && Array.isArray(d.errors) && d.errors.length) return d.errors.map((e) => [e.title, e.detail].filter(Boolean).join(': ')).join(' · ');
  if (d && d.error) return `${d.error.message || d.error}${d.error.error_data && d.error.error_data.details ? ` (${d.error.error_data.details})` : ''}`;
  return err.message;
};

class WhatsAppClient {
  constructor({
    token = process.env.WHATSAPP_TOKEN, phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID, version = process.env.WHATSAPP_API_VERSION || 'v21.0',
    telnyxKey = process.env.TELNYX_API_KEY, telnyxFrom = process.env.TELNYX_WHATSAPP_FROM || '+3255495865', http = axios,
  } = {}) {
    Object.assign(this, { token, phoneNumberId, version, telnyxKey, telnyxFrom, http });
  }

  get provider() { return this.telnyxKey ? 'telnyx' : (this.token && this.phoneNumberId ? 'meta' : null); }
  get configured() { return !!this.provider; }

  _tx(method, path, data, params) {
    return this.http.request({ method, url: `${TELNYX}${path}`, data, params, headers: { Authorization: `Bearer ${this.telnyxKey}`, 'Content-Type': 'application/json' }, timeout: 20000 });
  }

  /** to: cijfers in E.164 zonder "+" (bv. 32475123456). params: tekst voor {{1}}, {{2}}, … */
  async sendTemplate({ to, template, language = 'nl', params = [] }) {
    if (!this.configured) throw new Error('WhatsApp is nog niet gekoppeld.');
    const components = params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) }] : [];
    try {
      if (this.provider === 'telnyx') {
        const r = await this._tx('post', '/messages/whatsapp', {
          from: this.telnyxFrom, to: `+${String(to).replace(/^\+/, '')}`,
          whatsapp_message: { type: 'template', template: { name: template, language: { policy: 'deterministic', code: language }, components } },
        });
        return { id: r.data && r.data.data ? r.data.data.id || null : null };
      }
      const r = await this.http.post(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/messages`, {
        messaging_product: 'whatsapp', to, type: 'template', template: { name: template, language: { code: language }, components },
      }, { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15000 });
      return { id: r.data && r.data.messages && r.data.messages[0] ? r.data.messages[0].id : null };
    } catch (err) {
      throw new Error(errText(err));
    }
  }

  /** WhatsApp-bedrijfsaccount(s) bij Telnyx. */
  async _wabas() {
    const r = await this._tx('get', '/whatsapp/business_accounts');
    return (r.data && r.data.data) || [];
  }

  async _findTemplate(name, language) {
    const r = await this._tx('get', '/whatsapp/message_templates', undefined, { 'filter[search]': name });
    const list = (r.data && r.data.data) || [];
    return list.find((t) => t.name === name && (!t.language || t.language === language)) || list.find((t) => t.name === name) || null;
  }

  /** Status van het sjabloon (APPROVED, PENDING, REJECTED, …) of null als het nog niet bestaat. */
  async templateStatus(name, language) {
    if (this.provider !== 'telnyx') return null;
    try {
      const t = await this._findTemplate(name, language);
      return t ? { status: t.status || null, reason: t.rejection_reason || t.rejected_reason || null } : { status: 'MISSING' };
    } catch (err) {
      return { status: 'UNKNOWN', reason: errText(err) };
    }
  }

  /**
   * Nieuw herinneringssjabloon ter goedkeuring bij Meta indienen (via Telnyx).
   * body: tekst met {{1}}, {{2}}, …; example: voorbeeldwaarden in dezelfde volgorde.
   */
  async createTemplate({ name, language, body, example }) {
    if (this.provider !== 'telnyx') throw new Error('Tekst aanpassen kan enkel via Telnyx (TELNYX_API_KEY op Render).');
    try {
      const wabas = await this._wabas();
      if (!wabas.length) throw new Error('geen WhatsApp-bedrijfsaccount gevonden bij Telnyx — is het nummer gekoppeld?');
      const w = wabas[0];
      await this._tx('post', '/whatsapp/message_templates', {
        waba_id: w.waba_id || w.id, name, language, category: 'UTILITY',
        components: [{ type: 'BODY', text: body, ...(example.length ? { example: { body_text: [example] } } : {}) }],
      });
      return { name };
    } catch (err) {
      throw new Error(`Meta/Telnyx: ${errText(err)}`);
    }
  }
}

module.exports = { WhatsAppClient, DEFAULT_REMINDER_TEXT, REMINDER_FIELDS };
