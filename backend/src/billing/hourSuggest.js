/**
 * Voorstel: bij welk project hoort een urenregistratie? Enkel een voorstel, de gebruiker keurt goed.
 * Aanwijzingen, sterkste eerst: de deal op de afspraak; de titel van de werkbon (soort werk of woorden uit de projectnaam);
 * de tekst op de werkbon; wie het deed (Jeffrey en Matthias = elektriciteit, Arne en Peter = panelen en leidingwerk);
 * hoeveel voorziene uren er nog over zijn. Pure functies, getest.
 *   level: 'zeker' (deal of titel wijst één project aan) | 'waarschijnlijk' (medewerker/tekst) | 'gok' (niet vooraf aangevinkt)
 */
const THEMES = [
  ['pv', /zonnepan|\bpanelen\b|omvormer|\bomv\b|\bpv\b|\brails\b|vogelwering/], ['bat', /batt?t?erij|batterji|\bbatt?\b|battery|back-?up ?box|zoutbat/],
  ['laad', /laadpunt|laadpaal|laadkabel|laadstation|easee/], ['ems', /eniris|\bems\b|energiesturing|\beddi\b|ac ?thor|energiemanagement/], ['hw', /home?wizard|\bp1\b/],
  ['wpb', /warmtepompboiler|\bwpb\b/], ['wplw', /lucht\s*[-/]?\s*water|geotherm/], ['wpll', /lucht\s*[-/]?\s*lucht|airco|monoblock|koeling|binnen-?unit/], ['wp', /warmtepomp(?!boiler)/],
  ['boiler', /boiler/], ['verw', /vloerverwarm|\bvvw\b|radiator|verwarming|thermostaat|\bcv\b|convector|handdoek|handoek|chappe/], ['vent', /ventilat/],
  ['san', /sanit|afvoer|kraan|kranen|lavabo|toilet|\bwc\b|douche|\bbad\b|regenwater|waterverzacht|water station|waterverwarmer/],
  ['elek', /elektric|elektrit|400 ?v|3-?fase|zekering|bedrad|bekabel|verlicht|led-? ?lijn|ledlijn|drukknop|stopcontact|schakel|domotica|qbus|differentieel/], ['net', /camera|videofoon|hikvision|wifi|netwerk|\bmesh\b|alarm/],
];
const ELEK = { bat: 1, laad: 1, ems: 1, hw: 1, elek: 1, net: 1, pv: 0.4 };
const MECH = { pv: 1, wp: 1, wplw: 1, wpll: 1, wpb: 1, boiler: 1, verw: 1, vent: 1, san: 1 };
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const isCall = (s) => /^\s*(telefoongesprek|outgoing\b|incoming\b)/i.test(String(s || ''));
function themes(text) {
  const t = norm(text); const out = new Set(THEMES.filter(([, re]) => re.test(t)).map(([k]) => k));
  if (out.has('wpb')) out.delete('boiler');
  if (out.has('wplw') || out.has('wpll')) { out.delete('wp'); if (out.has('wpll')) out.delete('verw'); }
  return out;
}
const hits = (a, b) => [...a].filter((k) => b.has(k) || (k === 'wp' && (b.has('wplw') || b.has('wpll'))) || ((k === 'wplw' || k === 'wpll') && b.has('wp')) || (k === 'boiler' && b.has('wpb')) || (k === 'wpb' && b.has('boiler')));

const STOP = new Set(['plaatsen', 'plaatsing', 'aansluiten', 'afwerken', 'nakijken', 'bekijken', 'opstart', 'opstarten', 'werken', 'nieuwe', 'nieuw', 'voor', 'met', 'van', 'naar', 'het', 'een', 'systeem', 'diverse', 'verder', 'probleem', 'aanpassing', 'aanpassen', 'terug', 'door', 'stuks', 'installatie']);
const SAME = [[/^(extra|uitbreiding|bijplaats)/, 'extra'], [/^(vervang)/, 'vervangen'], [/^(vernieuw)/, 'vernieuwen'], [/^(herstel)/, 'herstellen'], [/^(ombouw)/, 'ombouw']];
const words = (s) => new Set((norm(s).replace(/tpk\s*(\d+)/g, 'tkf$1').match(/[a-z0-9]{2,}/g) || []).map((w) => (SAME.find(([re]) => re.test(w)) || [0, w])[1]).filter((w) => !STOP.has(w) && (w.length > 2 || /\d/.test(w))));

const team = (user) => (/^(jeffrey|matthias)\b/i.test(user || '') ? ELEK : /^(arne|peter)\b/i.test(user || '') ? MECH : null);
const days = (a, b) => (Date.parse(a) - Date.parse(b)) / 864e5;

/**
 * entries: [{ id, date, user, hours, description }]; titles: { id: { title, day, sure, dealId } };
 * projects: [{ projectId, dealId, title, orderedOn, estHours, hours }]. -> { id: { projectId, level, reason } }
 */
function suggestHours(entries, titles, projects) {
  const list = projects.map((p) => ({ ...p, th: themes(p.title), w: words(p.title) }));
  const freq = new Map(); for (const p of list) for (const w of p.w) freq.set(w, (freq.get(w) || 0) + 1);
  const out = {}; const open = []; const used = new Map(); // used: uren die dit voorstel al aan een project geeft
  for (const e of entries) {
    if (isCall(e.description)) continue; // volgt hieronder
    const t = (titles || {})[e.id] || {}; const day = t.day || e.date; const cands = list.filter((p) => p.orderedOn && days(day, p.orderedOn) >= 0);
    const deal = t.dealId && list.find((p) => p.dealId === t.dealId);
    if (deal) {
      // spreekt de titel de deal tegen ("Plaatsen batterij" op de deal van de omvormer) en past precies één ander project? Dan dat, ter controle.
      const want = themes(t.title); const other = want.size && !hits(want, deal.th).length ? cands.filter((p) => hits(want, p.th).length && days(day, p.orderedOn) <= 365) : [];
      const p = other.length === 1 ? other[0] : deal; used.set(p.projectId, (used.get(p.projectId) || 0) + (e.hours || 0));
      out[e.id] = { projectId: p.projectId, level: other.length ? 'waarschijnlijk' : 'zeker', reason: p === deal ? `de afspraak hangt aan deze deal${other.length ? ', maar de titel zegt iets anders' : ''}` : `werkbon "${t.title.slice(0, 60)}", al hangt de afspraak aan ${deal.title}` }; continue;
    }
    if (!cands.length) continue;
    const title = t.title || ''; const tt = themes(title); const tw = new Set([...words(title)].filter((w) => tt.size < 2 || !themes(w).size)); const td = themes(e.description); const crew = team(e.user);
    const rows = cands.map((p) => {
      const th = hits(tt, p.th); const tok = [...tw].filter((w) => p.w.has(w)); const name = th.length * 3 + tok.reduce((s, w) => s + 2 / freq.get(w), 0);
      const c = crew ? Math.max(0, ...[...p.th].map((k) => crew[k] || 0)) : 0; const old = days(day, p.orderedOn) > 365;
      return { p, name, th: th.length, c, text: hits(td, p.th).length ? 1 : 0, old, age: days(day, p.orderedOn) };
    });
    const top = Math.max(...rows.map((r) => r.name)); let pool = top > 0 ? rows.filter((r) => r.name >= top - 0.01) : rows.filter((r) => !r.old);
    if (!pool.length) continue;
    const label = t.title ? `werkbon "${title.slice(0, 60)}"` : 'geen titel';
    const set = (r, level, reason) => { out[e.id] = { projectId: r.p.projectId, level, reason }; used.set(r.p.projectId, (used.get(r.p.projectId) || 0) + (e.hours || 0)); };
    // zelfde soort werk al eens eerder besteld: het project van het laatste jaar
    if (top > 0 && pool.length > 1) { const recent = pool.filter((r) => !r.old); if (recent.length) pool = recent; }
    if (top > 0 && pool.length === 1) {
      // enkel een los woord gemeen (geen soort werk) is zeker als geen ander project ook in de buurt komt
      const second = Math.max(0, ...rows.filter((r) => r !== pool[0]).map((r) => r.name)); const clear = pool[0].th > 0 || (top >= 2 && top - second >= 1);
      set(pool[0], pool[0].old || t.sure === false || !clear ? 'waarschijnlijk' : 'zeker', label); continue;
    }
    const odd = top === 0 && tt.size > 0; // de titel noemt werk waar geen enkel project over gaat: niet zomaar op de medewerker afgaan
    if (pool.length === 1 && !odd) { set(pool[0], 'waarschijnlijk', 'enige project van het laatste jaar'); continue; }
    const score = (r) => r.c + r.text * 0.7; const s = pool.map(score).sort((a, b) => b - a); const best = pool.filter((r) => score(r) >= s[0] - 0.01);
    if (!odd && s[0] > 0 && best.length === 1 && s[0] - s[1] >= 0.3) {
      const r = best[0]; set(r, 'waarschijnlijk', `${top > 0 ? `${label} en ` : ''}${r.c > 0 ? `${String(e.user).split(' ')[0]} doet ${crew === ELEK ? 'elektriciteit' : 'panelen en leidingwerk'}` : 'tekst op de werkbon'}`); continue;
    }
    open.push({ best, set, odd, title });
  }
  // twijfel: waar zijn, na de voorstellen hierboven, nog de meeste voorziene uren over?
  const free = (r) => (r.p.estHours || 0) - (r.p.hours || 0) - (used.get(r.p.projectId) || 0);
  for (const { best, set, odd, title } of open) {
    const left = best.filter((r) => free(r) > 0).sort((a, b) => free(b) - free(a) || a.age - b.age); const r = left[0] || best.sort((a, b) => a.age - b.age)[0];
    set(r, 'gok', odd ? `geen project over "${title.slice(0, 60)}"` : left[0] ? 'meerdere projecten mogelijk; hier zijn nog de meeste voorziene uren over' : 'meerdere projecten mogelijk; dit is het recentste');
  }
  // telefoontjes: bij het werk dat er in de tijd het dichtst bij ligt
  const done = entries.filter((e) => out[e.id]); const by = new Map(list.map((p) => [p.projectId, p]));
  for (const e of entries) {
    if (!isCall(e.description)) continue;
    const near = done.filter((x) => days(e.date, by.get(out[x.id].projectId).orderedOn) >= 0).sort((a, b) => Math.abs(days(a.date, e.date)) - Math.abs(days(b.date, e.date)))[0];
    const only = list.filter((p) => p.orderedOn && days(e.date, p.orderedOn) >= 0 && days(e.date, p.orderedOn) <= 365).sort((a, b) => days(b.orderedOn, a.orderedOn))[0];
    if (near) out[e.id] = { projectId: out[near.id].projectId, level: out[near.id].level === 'gok' ? 'gok' : 'waarschijnlijk', reason: 'telefoon, bij het dichtstbijzijnde werk' };
    else if (only) out[e.id] = { projectId: only.projectId, level: 'waarschijnlijk', reason: 'telefoon, bij de recentste bestelling' };
  }
  return out;
}

module.exports = { suggestHours, themes, isCall };
