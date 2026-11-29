/**
 * Teamleader-endpoints voor de offerte-opvolging (open deals + offertes + notities).
 * Alleen endpoints/velden die in de officiële API-referentie (apiary.apib) staan:
 *  - deals.list     filter.status ['open'], include 'lead.customer'
 *  - deals.info     bevat `quotations: [{type,id}]`, include 'lead.customer'
 *  - contacts.info / companies.info  telephones, emails, addresses (fallback)
 *  - quotations.info status: open | accepted | expired | rejected | closed
 *  - dealPhases.list id + name
 *  - lostReasons.list id + name
 *  - deals.lose     id, reason_id (optioneel), extra_info (optioneel)
 *  - deals.update   estimated_closing_date
 *  - notes.list / notes.create   subject { type: 'deal', id }
 */
class QuotesApi {
  constructor(client) {
    this.client = client;
  }

  /** Alle open deals, inclusief sideloaded klanten. Geeft { deals, included } terug. */
  async listOpenDeals() {
    const deals = [];
    const included = [];
    const pageSize = 100;
    for (let page = 1; page <= 50; page += 1) {
      const res = await this.client.call('deals.list', {
        filter: { status: ['open'] },
        page: { size: pageSize, number: page },
        sort: [{ field: 'created_at', order: 'desc' }],
        include: 'lead.customer',
      });
      const items = res.data || [];
      deals.push(...items);
      if (res.included) {
        if (Array.isArray(res.included)) included.push(...res.included);
        else Object.entries(res.included).forEach(([type, arr]) => (arr || []).forEach((i) => included.push({ ...i, type: i.type || type })));
      }
      if (items.length < pageSize) break;
    }
    return { deals, included };
  }

  /** deals.info met sideloaded klant. Geeft { deal, included } terug. */
  async getDealWithCustomer(id) {
    const res = await this.client.call('deals.info', { id, include: 'lead.customer' });
    return { deal: res.data, included: res.included || null };
  }

  /** contacts.info of companies.info — voor telefoon/e-mail/adres als de sideload die niet bevat. */
  async getCustomer(type, id) {
    const res = await this.client.call(type === 'company' ? 'companies.info' : 'contacts.info', { id });
    return res.data;
  }

  async getQuotation(id) {
    const res = await this.client.call('quotations.info', { id });
    return res.data;
  }

  async listDealPhases() {
    return this.client.listAll('dealPhases');
  }

  async listLostReasons() {
    return this.client.listAll('lostReasons');
  }

  async listUsers() {
    return this.client.listAll('users');
  }

  async listDealNotes(dealId) {
    const res = await this.client.call('notes.list', {
      filter: { subject: { type: 'deal', id: dealId } },
      page: { size: 50, number: 1 },
    });
    return res.data || [];
  }

  async addDealNote(dealId, content) {
    const res = await this.client.call('notes.create', {
      subject: { type: 'deal', id: dealId },
      content,
    });
    return res.data;
  }

  async loseDeal(dealId, { reasonId, extraInfo }) {
    const body = { id: dealId };
    if (reasonId) body.reason_id = reasonId;
    if (extraInfo) body.extra_info = extraInfo;
    await this.client.call('deals.lose', body);
  }

  async setEstimatedClosingDate(dealId, date) {
    await this.client.call('deals.update', { id: dealId, estimated_closing_date: date });
  }
}

module.exports = QuotesApi;
