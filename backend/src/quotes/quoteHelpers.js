// één keer aanmaken (Intl-objecten zijn duur in geheugen)
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Pure helpers voor de offerte-opvolging — los van Express en Teamleader, dus testbaar. */

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function daysBetween(a, b) {
  return Math.round((startOfDay(b) - startOfDay(a)) / 86400000);
}

function parseDate(s) {
  if (!s) return null;
  const d = new Date(String(s).length === 10 ? `${s}T00:00:00` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !!parseDate(s);
}

function sanitizeText(s, max) {
  if (typeof s !== 'string') return '';
  return s.replace(/\u0000/g, '').trim().slice(0, max);
}

/** Opvolgstatus t.o.v. de geplande opvolg-/afsluitdatum van de deal. */
function followUpStatus(dateStr, now) {
  const d = parseDate(dateStr);
  if (!d) return { code: 'none', text: 'Geen opvolgdatum' };
  const diff = daysBetween(now, d);
  if (diff < 0) return { code: 'late', text: `${-diff}d te laat` };
  if (diff === 0) return { code: 'today', text: 'Vandaag' };
  if (diff <= 7) return { code: 'soon', text: `Binnen ${diff}d` };
  return { code: 'later', text: `Over ${diff}d` };
}

function resolveCustomerName(deal, included) {
  const ref = deal.lead && deal.lead.customer;
  if (!ref) return null;
  const match = (included || []).find((i) => i.id === ref.id);
  if (!match) return null;
  return match.name || [match.first_name, match.last_name].filter(Boolean).join(' ').trim() || null;
}

function buildListItem(deal, { included, lookups, feedback, views = null, now }) {
  const created = parseDate(deal.created_at);
  const phaseId = deal.current_phase && deal.current_phase.id;
  const userId = deal.responsible_user && deal.responsible_user.id;
  return {
    dealId: deal.id,
    title: deal.title || '',
    reference: deal.reference || null,
    customer: resolveCustomerName(deal, included) || 'Onbekende klant',
    customerRef: deal.lead && deal.lead.customer ? { type: deal.lead.customer.type, id: deal.lead.customer.id } : null,
    createdAt: deal.created_at || null,
    daysOpen: created ? daysBetween(created, now) : null,
    estimatedValue: deal.estimated_value || null,
    estimatedClosingDate: deal.estimated_closing_date || null,
    followUp: followUpStatus(deal.estimated_closing_date, now),
    phaseName: (phaseId && lookups.phases.get(phaseId)) || null,
    responsible: (userId && lookups.users.get(userId)) || null,
    webUrl: deal.web_url || null,
    lastFeedback: feedback
      ? { ...feedback, daysAgo: Math.max(0, daysBetween(new Date(feedback.at), now)) }
      : null,
    // offerte online bekeken (Teamleader CloudSign-melding); sinceFeedback = bekeken na de laatste opvolging
    views: views
      ? {
        count: views.count,
        lastAt: views.lastAt,
        quoteTitle: views.quoteTitle || null,
        daysAgo: Math.max(0, daysBetween(new Date(views.lastAt), now)),
        sinceFeedback: !feedback || new Date(views.lastAt) > new Date(feedback.at),
      }
      : null,
  };
}

/** Zoekt het sideloaded klantobject (contact of company) van een deal op in `included`. */
function findIncludedCustomer(deal, included) {
  const ref = deal && deal.lead && deal.lead.customer;
  if (!ref || !included) return null;
  const list = Array.isArray(included)
    ? included
    : Object.entries(included).flatMap(([type, arr]) => (arr || []).map((i) => ({ ...i, type: i.type || type })));
  return list.find((i) => i.id === ref.id) || null;
}

const ADDRESS_ORDER = ['primary', 'visiting', 'delivery', 'invoicing'];
const addressRank = (t) => { const i = ADDRESS_ORDER.indexOf(t); return i < 0 ? 99 : i; };
const PHONE_LABEL = { phone: 'Tel', mobile: 'GSM', fax: 'Fax' };

/**
 * Contactgegevens uit een Teamleader contact/company (vorm van contacts.info / companies.info):
 *   telephones: [{ type, number }], emails: [{ type, email }],
 *   addresses:  [{ type, address: { line_1, postal_code, city, country } }]
 * Geeft null terug als het object geen van die velden bevat (dan moet het opgehaald worden).
 */
function extractContactInfo(customer) {
  if (!customer) return null;
  const has = ['telephones', 'emails', 'addresses'].some((k) => Array.isArray(customer[k])) || !!customer.primary_address;
  if (!has) return null;
  const phones = (customer.telephones || [])
    .filter((t) => t && t.number && t.type !== 'fax')
    .map((t) => ({ label: PHONE_LABEL[t.type] || 'Tel', number: String(t.number) }));
  const emails = (customer.emails || []).filter((e) => e && e.email).map((e) => String(e.email));
  const addrs = [...(customer.addresses || [])];
  // contacts.list / sideload geeft enkel `primary_address` (geen `addresses`-array)
  if (customer.primary_address && !addrs.length) addrs.push({ type: 'primary', address: customer.primary_address });
  const sorted = addrs
    .filter((a) => a && a.address)
    .sort((a, b) => addressRank(a.type) - addressRank(b.type));
  const seen = new Set();
  const addresses = [];
  for (const a of sorted) {
    const x = a.address;
    const line = [x.line_1, [x.postal_code, x.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    if (!line || seen.has(line)) continue;
    seen.add(line);
    addresses.push({ type: a.type || null, text: line });
  }
  return { phones, emails, addresses };
}

/** Contactgegevens samenvoegen zonder dubbels (pure functie, getest). */
function mergeContact(a, b) {
  if (!a) return b ? { phones: [...b.phones], emails: [...b.emails], addresses: [...b.addresses] } : null;
  if (!b) return a;
  const nr = (x) => String(x).replace(/[^\d]/g, '').replace(/^32/, '0');
  const phones = [...a.phones]; for (const p of b.phones) if (!phones.some((q) => nr(q.number) === nr(p.number))) phones.push(p);
  const emails = [...a.emails]; for (const e of b.emails) if (!emails.some((q) => q.toLowerCase() === e.toLowerCase())) emails.push(e);
  const addresses = [...a.addresses]; for (const x of b.addresses) if (!addresses.some((q) => q.text === x.text)) addresses.push(x);
  return { ...a, phones, emails, addresses };
}

/** 'YYYY-MM-DD' + n dagen (kalenderdagen, Belgische datum van het startmoment). */
function addDaysIso(dateLike, n) {
  const base = FMT_BE_DATE.format(new Date(dateLike));
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Telt als "opgevolgd": een echte notitie (niet enkel 'niet bereikt') of via de cockpit verloren gezet. */
function isRealFollowUp(action, content) {
  if (action === 'lost') return true;
  if (action !== 'note') return false;
  return !/^📞 Gebeld — niet bereikt/.test(String(content || ''));
}

module.exports = { mergeContact, resolveCustomerName, addDaysIso, isRealFollowUp, findIncludedCustomer, extractContactInfo, buildListItem, followUpStatus, sanitizeText, isIsoDate, daysBetween };
