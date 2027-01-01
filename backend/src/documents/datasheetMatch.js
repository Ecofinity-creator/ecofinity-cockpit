/** Welke datasheet uit "Handleidingen" hoort bij welke offertelijn? Pure functies, getest. */

const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// woorden die niets over het toestel zeggen
const GENERIC = new Set(['datasheet', 'datasheets', 'data', 'sheet', 'technische', 'technisch', 'fiche', 'steekkaart', 'veiligheidssteekkaart', 'veiligheid', 'sds', 'msds', 'handleiding', 'installatiehandleiding', 'gebruikershandleiding',
  'montagehandleiding', 'installatie', 'gebruiker', 'manual', 'user', 'installation', 'quick', 'guide', 'brochure', 'productfiche', 'garantie', 'certificaat', 'certificate', 'ce', 'en', 'nl', 'fr', 'de', 'eng', 'copy', 'kopie', 'def', 'final', 'van', 'voor', 'the', 'of', 'and']);

/** Voorstel uit de bestandsnaam: "Easee Charge Up datasheet NL.pdf" -> "easee charge up". */
function defaultTerms(name) {
  const words = plain(name).replace(/\.[a-z0-9]{2,5}$/, '').replace(/\(.*?\)/g, ' ').replace(/[_,;]+/g, ' ').split(/\s+/)
    .filter((w) => w && w !== '-' && !GENERIC.has(w) && !/^v\d+([.]\d+)*$/.test(w) && !/^(19|20)\d{2}([-.]\d{2}){0,2}$/.test(w));
  return words.join('').length >= 4 ? words.join(' ') : '';
}

const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "msz-ay*" = alles wat zo begint. Zonder ster moet het woord daar eindigen ("440" mag wel gevolgd worden door "wp"). */
function wordRe(w) {
  const star = w.endsWith('*'); const core = star ? w.slice(0, -1) : w;
  return new RegExp(`(?<![a-z0-9])${esc(core)}${star ? '' : /\d$/.test(core) ? '(?!\\d)' : '(?![a-z0-9])'}`);
}
/** Zoektermen, gescheiden door komma of nieuwe lijn; binnen één term moeten alle woorden in dezelfde offertelijn staan. */
function compile(terms) {
  return plain(terms).split(/[,;\n]+/).map((t) => t.trim()).filter((t) => t.replace(/[^a-z0-9]/g, '').length >= 3)
    .map((t) => t.split(/\s+/).filter((w) => w.replace(/\*$/, '')).map(wordRe));
}
const hits = (compiled, text) => compiled.some((t) => t.every((re) => re.test(text)));

const REMARK = /^\s*(opmerking|opm[a-z]{2,4}\b|afspraken|gemaakte afspraken|onderhoud|documentatie|regie)/i;
/** Materiaal van de offerte -> [{ name, texts }]. Opmerkingen en afspraken tellen niet: daar staat vaak tekst over andere toestellen. */
function itemsOf(work) {
  return ((work && work.groups) || []).flatMap((g) => g.items || []).filter((i) => i.description && !REMARK.test(i.description)).map((i) => {
    const name = String(i.description).replace(/\s+/g, ' ').trim();
    const extra = String(i.details || '').split('\n').map((l) => l.trim()).filter(Boolean);
    return { name, texts: [name, ...extra.map((l) => `${name} ${l}`)].map(plain) };
  });
}

module.exports = { defaultTerms, compile, hits, itemsOf };
