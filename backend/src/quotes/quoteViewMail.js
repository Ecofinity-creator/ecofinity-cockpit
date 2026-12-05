/**
 * "Offerte bekeken"-meldingen van Teamleader (CloudSign) herkennen en aan een open deal koppelen.
 *
 * De Teamleader API heeft geen veld of webhook voor "offerte bekeken"; Teamleader stuurt wel een
 * mail naar de dealverantwoordelijke:
 *   Onderwerp: Je offerte "<offertetitel>" werd online bekeken door <klant>
 *   Tekst:     <klant> bekeek (19x) de offerte <offertetitel> van <dealtitel> in CloudSign.
 * In de tekstversie (Graph, body-content-type text) staan links als "tekst<https://…>".
 *
 * Pure functies — los van Graph en de database, dus testbaar.
 */
const { findIncludedCustomer } = require('./quoteHelpers');

const SUBJECT_RES = [
  /^\s*(?:(?:re|fw|fwd|doorst)\s*:\s*)*je offerte\s+["“”„'](.+?)["“”'‟]\s+werd online bekeken door\s+(.+?)\s*$/i,
  /^\s*(?:(?:re|fw|fwd)\s*:\s*)*your quotation\s+["“”'](.+?)["“”']\s+(?:was|has been) viewed online by\s+(.+?)\s*$/i,
];

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Vergelijkbare vorm van een naam/titel: kleine letters, zonder accenten, leestekens en dubbele spaties. */
function normName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parseViewSubject(subject) {
  for (const re of SUBJECT_RES) {
    const m = String(subject || '').match(re);
    if (m) return { quoteTitle: m[1].trim(), viewer: m[2].trim() };
  }
  return null;
}

const isViewSubject = (subject) => !!parseViewSubject(subject);

/**
 * Volledige melding ontleden. body = tekstversie van de mail (mag leeg zijn: dan enkel het onderwerp).
 * Geeft null als het geen "offerte bekeken"-melding is.
 */
function parseViewMail({ subject, body }) {
  const head = parseViewSubject(subject);
  if (!head) return null;
  const raw = String(body || '');
  const urls = [...raw.matchAll(/<(https?:\/\/[^>\s]+)>/g)].map((m) => m[1]);
  const text = raw.replace(/<https?:\/\/[^>\s]+>/g, '').replace(/\s+/g, ' ');

  const countM = text.match(/bekeek\s*\(\s*(\d+)\s*x\s*\)/i) || text.match(/viewed\s*\(\s*(\d+)\s*x\s*\)/i);
  const count = countM ? Number(countM[1]) : null;

  // "… van <dealtitel> in CloudSign"
  let dealTitle = null;
  const dm = text.match(/de offerte .+? van (.+?) in cloudsign/i) || text.match(/quotation .+? (?:of|for) (.+?) in cloudsign/i);
  if (dm) dealTitle = dm[1].trim();

  // deal-id uit een link (enkel als Teamleader een rechtstreekse deallink met UUID meestuurt)
  let dealId = null;
  for (const u of urls) {
    let decoded = u;
    try { decoded = decodeURIComponent(u); } catch (e) { /* laten zoals het is */ }
    const m = decoded.match(new RegExp(`deals?[/=](${UUID})`, 'i'));
    if (m) { dealId = m[1].toLowerCase(); break; }
  }
  return { ...head, count, dealTitle, dealId };
}

/** Klantnaam van een deal uit de sideloaded klanten (contacts/companies). */
function customerNameOf(deal, included) {
  const c = findIncludedCustomer(deal, included);
  if (!c) return '';
  return c.name || [c.first_name, c.last_name].filter(Boolean).join(' ');
}

/**
 * Welke open deal hoort bij deze melding?
 *  1. deal-id uit de link (als die bij een open deal hoort);
 *  2. klantnaam (+ dealtitel als er meerdere deals voor die klant open staan);
 *  3. enkel dealtitel, als die uniek is.
 * Twijfel = geen koppeling (nooit gokken). Geeft { dealId, how } of { dealId: null, reason }.
 */
function matchViewToDeal(parsed, deals, included) {
  const list = deals || [];
  if (parsed.dealId) {
    const hit = list.find((d) => String(d.id).toLowerCase() === parsed.dealId);
    if (hit) return { dealId: hit.id, how: 'link' };
  }
  const viewer = normName(parsed.viewer);
  const title = normName(parsed.dealTitle);
  const byCustomer = viewer ? list.filter((d) => normName(customerNameOf(d, included)) === viewer) : [];
  if (byCustomer.length === 1) return { dealId: byCustomer[0].id, how: 'klant' };
  if (byCustomer.length > 1) {
    const both = title ? byCustomer.filter((d) => normName(d.title) === title) : [];
    if (both.length === 1) return { dealId: both[0].id, how: 'klant+titel' };
    return { dealId: null, reason: `${byCustomer.length} open deals voor ${parsed.viewer}` };
  }
  if (title) {
    const byTitle = list.filter((d) => normName(d.title) === title);
    if (byTitle.length === 1) return { dealId: byTitle[0].id, how: 'titel' };
    if (byTitle.length > 1) return { dealId: null, reason: `${byTitle.length} open deals met titel "${parsed.dealTitle}"` };
  }
  return { dealId: null, reason: `geen open deal gevonden voor ${parsed.viewer}` };
}

module.exports = { parseViewMail, parseViewSubject, isViewSubject, matchViewToDeal, normName, customerNameOf };
