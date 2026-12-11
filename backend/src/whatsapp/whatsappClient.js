/**
 * WhatsApp Business (Cloud API van Meta): enkel goedgekeurde berichtsjablonen versturen.
 * Instellen via Render: WHATSAPP_TOKEN (permanent systeemgebruiker-token) en WHATSAPP_PHONE_NUMBER_ID.
 */
const axios = require('axios');

class WhatsAppClient {
  constructor({ token = process.env.WHATSAPP_TOKEN, phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID, version = process.env.WHATSAPP_API_VERSION || 'v21.0', http = axios } = {}) {
    Object.assign(this, { token, phoneNumberId, version, http });
  }

  get configured() { return !!(this.token && this.phoneNumberId); }

  /** to: cijfers in E.164 zonder "+" (bv. 32475123456). params: tekst voor {{1}}, {{2}}, … */
  async sendTemplate({ to, template, language = 'nl', params = [] }) {
    if (!this.configured) throw new Error('WhatsApp is nog niet gekoppeld.');
    try {
      const r = await this.http.post(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/messages`, {
        messaging_product: 'whatsapp', to, type: 'template',
        template: { name: template, language: { code: language }, components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) }] : [] },
      }, { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15000 });
      return { id: r.data && r.data.messages && r.data.messages[0] ? r.data.messages[0].id : null };
    } catch (err) {
      const e = err.response && err.response.data && err.response.data.error;
      throw new Error(e ? `${e.message}${e.error_data && e.error_data.details ? ` (${e.error_data.details})` : ''}` : err.message);
    }
  }
}

module.exports = { WhatsAppClient };
