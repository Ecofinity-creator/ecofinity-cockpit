/**
 * Minimale SOAP-client voor de Yuki Accounting-webservice (enkel lezen).
 *   Authenticate(accessKey) -> sessionID
 *   GLAccountBalance(sessionID, administrationID, transactionDate) -> saldi van alle grootboekrekeningen op die datum
 * Belgische omgeving: https://api.yukiworks.be (instelbaar via YUKI_BASE_URL).
 */
const axios = require('axios');

const NS = 'http://www.theyukicompany.com/';

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function envelope(method, params) {
  const body = Object.entries(params).map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method} xmlns="${NS}">${body}</${method}></soap:Body></soap:Envelope>`;
}

/** Administraties waar de sleutel bij kan (antwoord van Administrations). */
function parseAdministrations(xml) {
  let s = String(xml || '');
  if (/&lt;Administration\b/.test(s)) s = unesc(s);
  const out = []; const re = /<(?:\w+:)?Administration\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Administration>/g; let m;
  while ((m = re.exec(s)) !== null) {
    const id = (/\bID\s*=\s*"([^"]+)"/i.exec(m[1]) || [])[1]; const name = unesc(((/<(?:\w+:)?Name>([\s\S]*?)</.exec(m[2]) || [])[1] || '').trim());
    if (id) out.push({ id: id.trim(), name });
  }
  return out;
}

/** Saldibalans uit het antwoord van GLAccountBalance (met of zonder namespace-prefixen, eventueel ge-escaped). */
function parseBalances(xml) {
  let s = String(xml || '');
  if (/&lt;GLAccount\b/.test(s)) s = unesc(s);
  const out = [];
  const re = /<(?:\w+:)?GLAccount\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?GLAccount>/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const attrs = m[1];
    const code = (/\bCode\s*=\s*"([^"]*)"/i.exec(attrs) || [])[1];
    const amount = Number(((/<(?:\w+:)?Amount>\s*([-\d.,Ee+]+)\s*</.exec(m[2]) || [])[1] || '0').replace(',', '.'));
    const description = unesc(((/<(?:\w+:)?Description>([\s\S]*?)</.exec(m[2]) || [])[1] || '').trim());
    if (code) out.push({ code: code.trim(), description, amount: Number.isFinite(amount) ? amount : 0 });
  }
  return out;
}

/** Boekingen uit het antwoord van GLAccountTransactions: [{ id, date, description, amount, contact, code }]. */
function parseTransactions(xml) {
  let s = String(xml || '');
  if (/&lt;GLAccountTransaction\b/.test(s)) s = unesc(s);
  const out = []; const re = /<(?:\w+:)?GLAccountTransaction\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?GLAccountTransaction>/g; let m;
  const field = (body, name) => unesc(((new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(body) || [])[1] || '').trim());
  while ((m = re.exec(s)) !== null) {
    out.push({ id: (/\bID\s*=\s*"([^"]*)"/i.exec(m[1]) || [])[1] || null, date: field(m[2], 'Date').slice(0, 10), description: field(m[2], 'Description'),
      amount: Number(field(m[2], 'Amount').replace(',', '.')) || 0, contact: field(m[2], 'Contact'), code: field(m[2], 'GLAccountCode') });
  }
  return out;
}

class YukiClient {
  constructor({ accessKey, administrationId, baseUrl = 'https://api.yukiworks.be', http = axios } = {}) {
    this.accessKey = accessKey;
    this.administrationId = administrationId;
    this.url = `${String(baseUrl).replace(/\/$/, '')}/ws/Accounting.asmx`;
    this.http = http;
    this.session = null;
    this.sessionAt = 0;
  }

  get configured() { return !!(this.accessKey && this.administrationId); }

  async call(method, params) {
    const res = await this.http.post(this.url, envelope(method, params), {
      timeout: 60000, responseType: 'text', validateStatus: () => true,
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS}${method}"` },
    });
    const text = String(res.data || '');
    if (res.status >= 400 || /<(?:\w+:)?Fault>/.test(text)) {
      const msg = (/<faultstring>([\s\S]*?)<\/faultstring>/.exec(text) || [])[1];
      throw new Error(`Yuki ${method}: ${msg ? unesc(msg).trim().slice(0, 300) : `HTTP ${res.status}`}`);
    }
    return text;
  }

  async sessionId() {
    if (this.session && Date.now() - this.sessionAt < 20 * 60 * 1000) return this.session;
    const xml = await this.call('Authenticate', { accessKey: this.accessKey });
    const id = (/<(?:\w+:)?AuthenticateResult>([^<]*)</.exec(xml) || [])[1];
    if (!id) throw new Error('Yuki: aanmelden mislukt (geen sessie). Kijk de API-sleutel na.');
    this.session = id.trim(); this.sessionAt = Date.now();
    return this.session;
  }

  async administrations() { return parseAdministrations(await this.call('Administrations', { sessionID: await this.sessionId() })); }

  /** Alle boekingen in een periode (YYYY-MM-DD, beide inbegrepen); code leeg = alle rekeningen. */
  async transactions(from, to, code = '') {
    const ask = async () => this.call('GLAccountTransactions', { sessionID: await this.sessionId(), administrationID: this.administrationId, GLAccountCode: code, StartDate: from, EndDate: to });
    let xml;
    try { xml = await ask(); } catch (e) { if (!/session/i.test(e.message)) throw e; this.session = null; xml = await ask(); }
    if (!/GLAccountTransactions/.test(xml)) throw new Error('Yuki GLAccountTransactions: onverwacht antwoord');
    return parseTransactions(xml);
  }

  /** Saldi van alle grootboekrekeningen op datum (YYYY-MM-DD). */
  async balances(date) {
    const sid = await this.sessionId();
    try {
      return parseBalances(await this.call('GLAccountBalance', { sessionID: sid, administrationID: this.administrationId, transactionDate: date }));
    } catch (e) {
      if (/session/i.test(e.message)) { this.session = null; return parseBalances(await this.call('GLAccountBalance', { sessionID: await this.sessionId(), administrationID: this.administrationId, transactionDate: date })); }
      throw e;
    }
  }
}

module.exports = { YukiClient, parseTransactions, parseBalances, parseAdministrations, envelope };
