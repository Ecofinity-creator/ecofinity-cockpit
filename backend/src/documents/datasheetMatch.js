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
/** Zoektermen, gescheiden door komma of nieuwe lijn; binnen één term moeten alle woorden in dezelfde offertelijn staan.
 *  Met & vraag je twee toestellen in hetzelfde project: "suz-shwm40vah & erst20d-vm6e". */
function compile(terms) {
  return plain(terms).split(/[,;\n]+/).map((t) => t.trim()).filter((t) => t.replace(/[^a-z0-9]/g, '').length >= 3)
    .map((t) => t.split('&').map((p) => p.trim()).filter((p) => p.replace(/[^a-z0-9]/g, '').length >= 2).map((p) => { const ws = p.split(/\s+/).filter((w) => w.replace(/\*$/, '')); return Object.assign(ws.map(wordRe), { model: ws.some((w) => /^[a-z]{2,}-[a-z]*\d/.test(w)) }); })).filter((t) => t.length);
}
const partHits = (part, text) => part.every((re) => re.test(text));
const hits = (compiled, text) => compiled.some((t) => t.every((part) => partHits(part, text)));
/** Welke offertelijnen van dit project horen bij deze zoektermen? [] = het toestel zit niet in dit project. */
function matchItems(compiled, items) {
  const out = new Set();
  for (const t of compiled) {
    // in de uitleg onder een lijn staan vaak andere toestellen ("compatibel met G3 T10"): daar telt enkel een volledig modelnummer, bv. mxz-3f68vf
    const per = t.map((part) => items.filter((i) => i.texts.some((x, n) => (!n || part.model) && partHits(part, x))));
    if (per.every((l) => l.length)) per.flat().forEach((i) => out.add(i));
  }
  return items.filter((i) => out.has(i));
}

const REMARK = /^\s*(opmerking|opm[a-z]{2,4}\b|afspraken|gemaakte afspraken|onderhoud|documentatie|regie)/i;
/** Materiaal van de offerte -> [{ name, texts }]. Opmerkingen en afspraken tellen niet: daar staat vaak tekst over andere toestellen. */
function itemsOf(work) {
  return ((work && work.groups) || []).flatMap((g) => g.items || []).filter((i) => i.description && !REMARK.test(i.description)).map((i) => {
    const name = String(i.description).replace(/\s+/g, ' ').trim();
    const extra = String(i.details || '').split('\n').map((l) => l.trim()).filter(Boolean);
    return { name, texts: [name, ...extra.map((l) => `${name} ${l}`)].map(plain) };
  });
}

module.exports = { defaultTerms, compile, hits, matchItems, itemsOf };
