/**
 * Klant zoeken in Teamleader (contacten + bedrijven) met zoekterm.
 *
 * Teamleader zoekt op een stuk van de naam ("ruyden" vindt "Van geertruyden"), maar verdraagt geen
 * tikfouten ("geetruyden" vindt niets). Geeft de gewone zoekopdracht niets, dan zoeken we opnieuw op
 * stukken van de langste woorden (begin en einde) en houden enkel namen over die sterk op de zoekterm
 * lijken. Die komen terug met suggested: true ("Bedoelde je …?").
 */
const { extractContactInfo } = require('../quotes/quoteHelpers');

const STOP = new Set(['van', 'de', 'der', 'den', 'het', 'vande', 'vanden', 'vander', 'le', 'la', 'du', 'des', 'bv', 'bvba', 'nv', 'srl', 'sprl', 'comm', 'en']);
const MIN_SCORE = 0.75;

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const words = (s) => fold(s).split(/[^a-z0-9]+/).filter(Boolean);

function lev(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const ratio = (a, b) => 1 - lev(a, b) / Math.max(a.length, b.length, 1);

/** Hoe goed lijkt een naam op de zoekterm (0..1): gemiddelde van de beste match per betekenisvol zoekwoord. */
function similarity(query, name) {
  const q = words(query).filter((w) => w.length >= 3 && !STOP.has(w));
  const n = words(name);
  if (!q.length || !n.length) return 0;
  // namen als "van geertruyden" ook aaneen vergelijken
  const joined = n.map((w, i) => (i + 1 < n.length ? w + n[i + 1] : null)).filter(Boolean);
  const pool = [...n, ...joined];
  const per = q.map((w) => Math.max(...pool.map((x) => (x.startsWith(w) && w.length >= 4 ? 1 : ratio(w, x)))));
  return per.reduce((a, b) => a + b, 0) / per.length;
}

/** Extra zoektermen bij een tikfout: begin (4 letters) en einde (5 letters) van de langste woorden. */
function fuzzyTerms(query) {
  const ws = [...new Set(words(query).filter((w) => w.length >= 5 && !STOP.has(w)))].sort((a, b) => b.length - a.length).slice(0, 2);
  const terms = [];
  for (const w of ws) terms.push(w.slice(-5), w.slice(0, 4));
  return [...new Set(terms)].slice(0, 4);
}

async function listTerm(client, term, size, errors) {
  const out = [];
  for (const [endpoint, type] of [['contacts.list', 'contact'], ['companies.list', 'company']]) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await client.call(endpoint, { filter: { term }, page: { size, number: 1 } });
      for (const c of res.data || []) {
        const info = extractContactInfo(c) || { phones: [], emails: [], addresses: [] };
        out.push({
          type, id: c.id,
          name: type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' '),
          phone: info.phones[0] ? info.phones[0].number : null,
          email: info.emails[0] || null,
          address: info.addresses[0] ? info.addresses[0].text : null,
        });
      }
    } catch (err) { errors.push(`${type}: ${err.message}`); }
  }
  return out;
}

async function searchCustomers(client, q) {
  const errors = [];
  const direct = await listTerm(client, q, 8, errors);
  if (direct.length) return { results: direct, errors };
  // niets gevonden: misschien een tikfout
  const seen = new Map();
  for (const t of fuzzyTerms(q)) {
    // eslint-disable-next-line no-await-in-loop
    for (const r of await listTerm(client, t, 50, errors)) if (!seen.has(r.id)) seen.set(r.id, r);
  }
  const results = [...seen.values()]
    .map((r) => ({ ...r, score: similarity(q, r.name) }))
    .filter((r) => r.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ score, ...r }) => ({ ...r, suggested: true }));
  return { results, errors: results.length ? [] : errors };
}

module.exports = { searchCustomers, similarity, fuzzyTerms };
