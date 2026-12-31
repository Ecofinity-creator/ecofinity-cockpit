const assert = require('assert');
const fs = require('fs');
const path = require('path');
// de versiering in de app = die in de cockpit (zelfde tekeningen en zelfde data)
const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
const cut = (s, end) => s.slice(s.indexOf('function easterOf('), s.indexOf(end));
const cockpit = cut(read('frontend/ecofinity-cockpit.html'), 'function showSeason(');
const app = cut(read('app/src/core/season.tsx'), '/** Tekeningetje van het moment')
  .replace('(y: number): number[] ', '(y)').replace(': Record<string, [string, string]>', '').replace('export function', 'function').replace('(iso: string): string | null ', '(iso)');
assert.strictEqual(app.trim(), cockpit.trim(), 'versiering in app en cockpit verschilt');
const seasonFor = new Function(`${cockpit}; return seasonFor;`)();
const want = { '2026-12-31': 'nieuwjaar', '2027-01-06': 'nieuwjaar', '2027-01-07': null, '2027-02-14': 'valentijn', '2027-03-28': 'pasen', '2027-07-01': 'zomer', '2027-10-31': 'halloween', '2027-12-06': 'sint', '2027-12-25': 'kerst', '2027-09-15': null };
for (const [d, s] of Object.entries(want)) assert.strictEqual(seasonFor(d), s, d);
console.log('SEASON OK');
