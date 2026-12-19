/**
 * Code 128 (code set B) als SVG, zonder externe bibliotheek. Leesbaar voor elke gewone barcodescanner.
 * Ondersteunt de afdrukbare ASCII-tekens 32–126 (ruim voldoende voor RET-2026-0001 en RMA-nummers).
 */
const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232',
];
const STOP = '2331112';
const START_B = 104;

/** Waarden (start, data, controle) voor een tekst. Gooit een fout bij niet-ondersteunde tekens. */
function encodeValues(text) {
  const s = String(text == null ? '' : text);
  if (!s.length) throw new Error('Lege barcode.');
  if (s.length > 60) throw new Error('Barcodetekst te lang.');
  const data = [...s].map((ch) => {
    const c = ch.charCodeAt(0);
    if (c < 32 || c > 126) throw new Error(`Teken "${ch}" kan niet in een barcode.`);
    return c - 32;
  });
  const check = data.reduce((sum, v, i) => sum + v * (i + 1), START_B) % 103;
  return [START_B, ...data, check];
}

/** Breedtes (afwisselend balk, ruimte, …) inclusief stopteken. */
function widths(text) {
  return (encodeValues(text).map((v) => PATTERNS[v]).join('') + STOP).split('').map(Number);
}

/** SVG met de balken (en optioneel de tekst eronder). module = breedte van de smalste balk. */
function toSvg(text, { module = 2, height = 70, quiet = 10, label = true } = {}) {
  const w = widths(text);
  let x = quiet * module;
  const bars = [];
  w.forEach((n, i) => {
    if (i % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${n * module}" height="${height}"/>`);
    x += n * module;
  });
  const total = x + quiet * module;
  const textH = label ? 18 : 0;
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${height + textH}" width="${total}" height="${height + textH}" shape-rendering="crispEdges">`
    + `<rect width="100%" height="100%" fill="#fff"/><g fill="#000">${bars.join('')}</g>`
    + (label ? `<text x="${total / 2}" y="${height + 15}" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="15" letter-spacing="1">${esc(text)}</text>` : '')
    + '</svg>';
}

module.exports = { encodeValues, widths, toSvg, PATTERNS, STOP };
