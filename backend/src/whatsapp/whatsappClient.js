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

/** Het herinneringssjabloon dat we bij Meta laten goedkeuren (via Telnyx). */
const REMINDER_TEMPLATE = {
  category: 'UTILITY',
  body: 'Herinnering van Ecofinity\n\n{{1}}, we herinneren u graag aan onze afspraak morgen, {{2}}, {{3}}.\n\nPast dit nog? Tik hieronder op een knop of stuur ons gerust een berichtje.',
  example: ['Beste Steven', 'maandag 14/12/2026', 'van 8:00 tot 12:00'],
  buttons: ['OK, tot morgen', 'Graag verzetten'],
};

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
   * Eenmalig instellen bij Telnyx: webhook voor antwoorden van klanten + het herinneringssjabloon
   * laten goedkeuren door Meta. Geeft per stap terug wat er gebeurde (ook bij fouten).
   */
  async setupTelnyx({ webhookUrl, template, language }) {
    if (this.provider !== 'telnyx') throw new Error('TELNYX_API_KEY staat niet op Render.');
    const steps = [];
    let wabas = [];
    try {
      wabas = await this._wabas();
      if (!wabas.length) throw new Error('geen WhatsApp-bedrijfsaccount gevonden — is het nummer gekoppeld in Telnyx?');
      steps.push({ step: 'Bedrijfsaccount', ok: true, detail: wabas.map((w) => w.name || w.waba_id || w.id).join(', ') });
    } catch (err) {
      steps.push({ step: 'Bedrijfsaccount', ok: false, detail: errText(err) });
      return { steps };
    }
    const waba = wabas[0];
    const id = waba.id || waba.waba_id;
    const wabaId = waba.waba_id || waba.id;
    try {
      await this._tx('patch', `/whatsapp/business_accounts/${encodeURIComponent(id)}/settings`, { webhook_url: webhookUrl, webhook_enabled: true });
      steps.push({ step: 'Webhook (antwoorden van klanten)', ok: true, detail: webhookUrl });
    } catch (err) {
      steps.push({ step: 'Webhook (antwoorden van klanten)', ok: false, detail: errText(err) });
    }
    try {
      const existing = await this._findTemplate(template, language);
      if (existing) {
        steps.push({ step: 'Sjabloon', ok: true, detail: `bestaat al (${existing.status || 'status onbekend'})` });
      } else {
        await this._tx('post', '/whatsapp/message_templates', {
          waba_id: wabaId, name: template, language, category: REMINDER_TEMPLATE.category,
          components: [
            { type: 'BODY', text: REMINDER_TEMPLATE.body, example: { body_text: [REMINDER_TEMPLATE.example] } },
            { type: 'BUTTONS', buttons: REMINDER_TEMPLATE.buttons.map((text) => ({ type: 'QUICK_REPLY', text })) },
          ],
        });
        steps.push({ step: 'Sjabloon', ok: true, detail: 'aangevraagd — Meta keurt het meestal binnen enkele minuten tot een dag goed' });
      }
    } catch (err) {
      steps.push({ step: 'Sjabloon', ok: false, detail: errText(err) });
    }
    return { steps };
  }
}

module.exports = { WhatsAppClient, REMINDER_TEMPLATE };
