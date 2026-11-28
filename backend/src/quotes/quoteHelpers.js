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

function buildListItem(deal, { included, lookups, feedback, now }) {
  const created = parseDate(deal.created_at);
  const phaseId = deal.current_phase && deal.current_phase.id;
  const userId = deal.responsible_user && deal.responsible_user.id;
  return {
    dealId: deal.id,
    title: deal.title || '',
    reference: deal.reference || null,
    customer: resolveCustomerName(deal, included) || 'Onbekende klant',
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
  };
}

module.exports = { buildListItem, followUpStatus, sanitizeText, isIsoDate, daysBetween };
