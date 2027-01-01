/** Demo-variant met dezelfde interface als QuoteFollowupService (MOCK_MODE=true). Alles in geheugen. */
const { buildListItem, sanitizeText, isIsoDate } = require('./quoteHelpers');

const REF = new Date(2026, 8, 27);
const iso = (offset) => { const d = new Date(REF); d.setDate(d.getDate() + offset); return d.toISOString().slice(0, 10); };

const LOST_REASONS = [
  { id: 'lr-1', name: 'Elders besteld' },
  { id: 'lr-2', name: 'Te duur' },
  { id: 'lr-3', name: 'Project uitgesteld' },
  { id: 'lr-4', name: 'Geen reactie meer' },
];

const SEED = [
  ['Familie Maes', 'Warmtepomp lucht/water', -34, -3, 14200, 'Offerte verstuurd', 'Steven'],
  ['Familie Wouters', 'Zonnepanelen 10 st.', -21, 0, 6850, 'Offerte verstuurd', 'Steven'],
  ['Familie Lambrecht', 'Thuisbatterij 10 kWh', -15, 4, 7400, 'Nabellen', 'Jonas'],
  ['Bakkerij Verhaeghe', 'Zonnepanelen 32 st.', -48, -12, 21900, 'Onderhandeling', 'Steven'],
  ['Familie Goossens', 'Laadpaal', -6, 12, 1650, 'Offerte verstuurd', 'Jonas'],
  ['Familie De Clercq', 'Warmtepomp lucht/lucht', -62, null, 4900, 'Nabellen', null],
  ['Familie Van Damme', 'Zonnepanelen + batterij', -9, 2, 13300, 'Offerte verstuurd', 'Steven'],
];

/** Demo: de laatste vier maanden. */
function demoMonths(now = new Date()) {
  return [[38, 52, 30, 6, 41200, 9, 48], [61, 84, 51, 12, 78400, 15, 57], [54, 70, 44, 15, 96300, 11, 65], [6, 9, 5, 1, 8500, 2, 66]].map((r, i) => ({
    month: new Date(Date.UTC(now.getFullYear(), now.getMonth() - 3 + i, 1)).toISOString().slice(0, 7),
    followed: r[0], calls: r[1], reached: r[2], wonCount: r[3], wonValue: r[4], lostCount: r[5], due: 100, followedTotal: r[6], followedPct: r[6],
  }));
}

class MockQuoteFollowupService {
  constructor() {
    this.deals = SEED.map(([customer, title, created, follow, value, phase, user], i) => ({
      id: `DEMO-Q${i + 1}`,
      title,
      reference: `2026/${500 + i}`,
      created_at: iso(created),
      estimated_closing_date: follow == null ? null : iso(follow),
      estimated_value: { amount: value, currency: 'EUR' },
      current_phase: { id: phase },
      responsible_user: user ? { id: user } : null,
      lead: { customer: { type: 'contact', id: `c${i}` } },
      _customer: customer,
    }));
    this.log = [];
  }

  _lookups() {
    return {
      phases: new Map(['Offerte verstuurd', 'Nabellen', 'Onderhandeling'].map((p) => [p, p])),
      users: new Map([['Steven', 'Steven'], ['Jonas', 'Jonas']]),
      lostReasons: LOST_REASONS,
    };
  }

  async listOpenQuotes() {
    const included = this.deals.map((d) => ({ id: d.lead.customer.id, name: d._customer }));
    const items = this.deals.map((d) => {
      const fb = this.log.filter((l) => l.dealId === d.id && l.action !== 'lost').slice(-1)[0] || null;
      return buildListItem(d, { included, lookups: this._lookups(), feedback: fb, now: REF });
    });
    return { items, fetchedAt: REF.toISOString(), lostReasons: LOST_REASONS, demo: true };
  }

  async getQuoteDetail(dealId) {
    const d = this.deals.find((x) => x.id === dealId);
    if (!d) throw Object.assign(new Error('Deal niet gevonden'), { status: 404 });
    const notes = this.log.filter((l) => l.dealId === dealId && l.action === 'note').reverse()
      .map((l) => ({ id: l.at, content: l.content, addedAt: l.at, author: l.author }));
    return {
      dealId,
      status: 'open',
      contact: {
        phones: [{ label: 'GSM', number: `+32 47${dealId.slice(-1)} 12 34 5${dealId.slice(-1)}` }],
        emails: [`${d._customer.split(' ').pop().toLowerCase()}@voorbeeld.be`],
        addresses: [{ type: 'primary', text: `Stationsstraat ${dealId.slice(-1)}, 9660 Brakel` }],
      },
      contactError: null,
      quotations: [{ id: `${dealId}-OFF`, name: d.title, status: 'open', createdAt: d.created_at, total: { tax_exclusive: d.estimated_value } }],
      notes,
      notesError: null,
      cockpitLog: this.log.filter((l) => l.dealId === dealId).reverse(),
    };
  }

  async getStats() {
    const real = new Set(this.log.filter((l) => l.action === 'lost' || (l.action === 'note' && !/niet bereikt/.test(l.content))).map((l) => l.dealId));
    const due = this.deals.length + this.log.filter((l) => l.action === 'lost').length;
    return { due, followed: real.size, followedPct: due ? Math.round((real.size / due) * 100) : null, wonCount: 0, wonValue: 0, currency: 'EUR', pendingOutcomes: 0, since: null, months: demoMonths(), demo: true };
  }

  async getStatsHistory() {
    // demo: 30 dagen oplopend verloop
    const out = [];
    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      const pct = Math.min(85, 20 + (29 - i) * 2);
      out.push({ day: d, due: 100, followed: pct, followedPct: pct, wonCount: Math.floor((29 - i) / 4), wonValue: Math.floor((29 - i) / 4) * 8500 });
    }
    return out;
  }

  async snapshotIfDue() {}

  async addFeedback(dealId, { content, author }) {
    const text = sanitizeText(content, 5000);
    if (!text) throw Object.assign(new Error('Feedback mag niet leeg zijn.'), { status: 400 });
    this.log.push({ dealId, action: 'note', content: text, author: sanitizeText(author, 80) || null, at: new Date().toISOString() });
    return { ok: true };
  }

  async setFollowUpDate(dealId, { date, author }) {
    if (!isIsoDate(date)) throw Object.assign(new Error('Ongeldige datum.'), { status: 400 });
    const d = this.deals.find((x) => x.id === dealId);
    if (d) d.estimated_closing_date = date;
    this.log.push({ dealId, action: 'follow_up', content: `Volgende opvolging: ${date}`, author: sanitizeText(author, 80) || null, at: new Date().toISOString() });
    return { ok: true };
  }

  async markLost(dealId, { confirm, reasonId, extraInfo, author }) {
    if (confirm !== true) throw Object.assign(new Error('Bevestiging ontbreekt.'), { status: 400 });
    const reason = (LOST_REASONS.find((r) => r.id === reasonId) || {}).name;
    this.log.push({ dealId, action: 'lost', content: [reason, extraInfo].filter(Boolean).join(' — '), author: author || null, at: new Date().toISOString() });
    this.deals = this.deals.filter((x) => x.id !== dealId);
    return { ok: true };
  }
}

module.exports = MockQuoteFollowupService;
