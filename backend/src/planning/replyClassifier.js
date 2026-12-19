/**
 * Antwoord van de klant op het voorstel van uitvoeringsdatum: duidelijk akkoord of nakijken?
 * Bewust voorzichtig: enkel 'confirm' als er een akkoord-woord staat, geen enkel teken van
 * "past niet / andere datum / vraag". Al de rest = 'review' (mens kijkt het na).
 */
const NEGATIVE = [
  /\bpast\s+(?:\w+\s+){0,2}niet\b/, /\bniet\s+(?:\w+\s+){0,2}passen\b/, /\bkan\s+(?:\w+\s+){0,3}niet\b/, /\blukt\s+(?:\w+\s+){0,2}niet\b/,
  /\bniet\s+mogelijk\b/, /\bonmogelijk\b/, /\bhelaas\b/, /\bspijtig\b/, /\bjammer\b/, /\bandere\s+(?:datum|dag|data|moment|week)\b/,
  /\bliever\b/, /\bverplaats/, /\buitstel/, /\bniet\s+thuis\b/, /\bafwezig\b/, /\bop\s+reis\b/, /\bvakantie\b/, /\bverlof\b/,
  /\bniet\s+(?:goed|ok|oke|akkoord)\b/, /\bgeen\s+(?:goed|ok|akkoord)\b/, /\bmaar\b/, /\bwel\s+pas\b/, /\bpas\s+vanaf\b/, /\bnog\s+niet\b/,
  /\bannuler/, /\bniet\s+door\b/, /\bwachten\b/, /\bvroeger\b/, /\blater\b/,
];
const POSITIVE = [
  /\bok\b/, /\boke\b/, /\bokay\b/, /\bakkoord\b/, /\bprima\b/, /\bperfect\b/, /\bin\s+orde\b/, /\bpast\b/, /\bpassen\b/, /\bgoed\b/,
  /\bja\b/, /\btop\b/, /\bsuper\b/, /\bbevestig/, /\bgeen\s+probleem\b/, /\bkomt\s+goed\s+uit\b/, /\bnoteren\b/, /\bgenoteerd\b/,
  /\bdat\s+is\s+goed\b/, /\bafgesproken\b/, /\bdeal\b/, /\bfijn\b/, /\bwelkom\b/,
  /\blukt\b/, /\bzeker\b/, /\btot\s+dan\b/, /\bschikt\b/, /\bkomt\s+(?:me|ons)\s+goed\b/,
];

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function classifyReply(text) {
  const t = normalize(text).slice(0, 600);
  if (!t.trim()) return { decision: 'review', reason: 'leeg antwoord' };
  const neg = NEGATIVE.find((re) => re.test(t));
  if (neg) return { decision: 'review', reason: 'antwoord bevat een voorbehoud of andere datum' };
  if (t.includes('?')) return { decision: 'review', reason: 'antwoord bevat een vraag' };
  if (POSITIVE.some((re) => re.test(t))) return { decision: 'confirm', reason: 'akkoord' };
  return { decision: 'review', reason: 'geen duidelijk akkoord' };
}

module.exports = { classifyReply };
