/**
 * Telefoonnummers vergelijkbaar maken, los van de schrijfwijze: het resultaat zijn de cijfers in
 * E.164 zonder "+" (0475/12.34.56, +32 475 12 34 56, 0032475123456 en +32 (0)475… -> 32475123456).
 * Geeft null voor iets wat geen volledig nummer is (anoniem, intern toestel, niet-ingevulde variabele).
 */
function phoneKey(raw) {
  let s = String(raw == null ? '' : raw).trim().slice(0, 60);
  if (/[{}$]/.test(s)) return null; // niet-ingevulde variabele van Bubble
  s = s.replace(/^tel:/i, '').replace(/\(0\)/g, '');
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (plus) { /* al internationaal */ } else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = `32${d.slice(1)}`;
  else if (!(d.startsWith('32') && d.length >= 10) && d.length <= 9) d = `32${d}`;
  if (d.startsWith('320')) d = `32${d.slice(3)}`; // +32 0475…
  return d.length >= 10 && d.length <= 15 ? d : null;
}

/** Alle nummers in één Teamleader-veld ("0475 12 34 56 of 055 49 58 65"). */
function phoneKeys(raw) {
  const parts = String(raw == null ? '' : raw).split(/[;,]|\s+(?:of|en|or|ou)\s+/i);
  return [...new Set(parts.map(phoneKey).filter(Boolean))];
}

module.exports = { phoneKey, phoneKeys };
