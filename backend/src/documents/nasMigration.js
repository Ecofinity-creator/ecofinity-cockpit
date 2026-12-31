/**
 * Verhuis van de projectmappen op de NAS (Synology) naar de projectdossiers in SharePoint.
 *
 *  1. De mappenlijst van de NAS (W:\ = Projecten, Y:\ = Offertes; gemaakt met PowerShell) wordt in de
 *     cockpit ingelezen. De browser vat ze samen per klantmap; enkel die samenvatting komt hier binnen.
 *  2. Elke klantmap wordt gekoppeld aan een lopend project (klantnaam + categorie vs. projecttype).
 *     Zeker -> automatisch; klant zeker maar project niet -> eigen map rechtstreeks onder de klant (31/12/2026: per klant
 *     één map, met daaronder de projecten); twijfel -> kiezen in de cockpit; niets -> eventueel een nieuwe klantmap.
 *     Er wordt nergens iets overschreven: bij een naamconflict komt de NAS-versie er met "(NAS)" naast.
 *     "Afgewerkte projecten" gaat ongeordend naar een archiefmap. "Zonder gevolg" (offertes) blijft op de NAS.
 *  3. Het kopieerplan (JSON) gaat naar een PowerShell-script op de pc met de NAS-schijven. Dat script
 *     uploadt rechtstreeks naar SharePoint (Microsoft Graph, met de eigen aanmelding). De NAS blijft ongewijzigd.
 *  4. Daarna sorteert de cockpit "00 Van NAS" in de vaste submappen van het dossier.
 */
const { nameKeys: rawKeys } = require('../materials/deliveryMailParse');
const { safeName } = require('./documentService');

const keyMemo = new Map(); // zelfde namen komen duizenden keren terug
const nameKeys = (s) => { const k = String(s || ''); let v = keyMemo.get(k); if (!v) { v = rawKeys(k); if (keyMemo.size > 20000) keyMemo.clear(); keyMemo.set(k, v); } return [...v]; };

const INBOX = '00 Van NAS';
const FINISHED = 'afgewerkte projecten';
/** Verzamelmap voor wat bij geen enkele klant hoort (enkel als je daar in de cockpit voor kiest). */
const NO_CUSTOMER = '_Zonder klant (NAS)';
/** Mappen bovenaan de NAS die een categorie zijn (daaronder: klantmappen). */
const CATEGORIES = ['pv', 'batterijen', 'laadpunten', 'warmtepompen', 'wp boilers', 'zonneboilers', 'totaalprojecten technieken', 'elektriciteit',
  'onderhoud', 'onderhoudscontracten', 'herstellingen', 'keuringen digitaal', 'ventilatie', 'sanitair', 'domotica', "camera's", 'stekkerpanelen',
  'camera bewaking', 'cv', 'warmtepompboilers', 'waterontharders',
  'epc type a', 'epc type c', 'studie projecten']; // verzamelmappen met klantmappen erin (Steven, 31/12/2026)
/** EPC-dossiers staan vaak op adres in plaats van op klantnaam: samen in één map, anders worden straten klanten. */
const EPC_ADDRESS = '_EPC op adres';
const IS_ADDRESS = /\d+\s*,|(straat|steenweg|heerweg|baan|laan|plein|dreef)\b/i;
/** Bovenaan overslaan (geen klantmappen). */
const SKIP_TOP = ['zonder gevolg', 'network trash folder', 'trashbox', '#recycle', '@eadir', 'synologydrive', 'prijslijsten',
  'berekening prijzen', 'ai', 'bartec'];
/** Welk projecttype hoort bij een categorie (op de projecttitel). */
const CAT_TYPE = {
  pv: /zon|pv\b|panel|stekkerpaneel/i, batterijen: /batterij|thuisbatterij|alpha|\bess\b|opslag/i, laadpunten: /laad/i,
  warmtepompen: /warmtepomp|\bwp\b|ecodan|lucht|geothermie|monoblock/i, 'wp boilers': /boiler/i, zonneboilers: /zonneboiler/i,
  ventilatie: /ventilatie|\bd-?systeem/i, elektriciteit: /elektr|keuring|bord/i, stekkerpanelen: /stekker/i,
  warmtepompboilers: /boiler/i, cv: /\bcv\b|ketel|verwarming/i, sanitair: /sanitair|badkamer|douche|toilet|kraan/i, domotica: /domotica|knx|loxone/i,
  'camera bewaking': /camera|videofoon/i, "camera's": /camera|videofoon/i, waterontharders: /onthard|verzacht/i,
  herstellingen: /herstel|vervang/i, onderhoud: /onderhoud|nazicht/i,
};
/** Leesbare naam van een categorie of voorvoegsel (Steven, 31/12/2026: PV = zonnepanelen, WP = warmtepomp, …). */
const KIND = {
  pv: 'Zonnepanelen', zonnepanelen: 'Zonnepanelen', wp: 'Warmtepomp', warmtepomp: 'Warmtepomp', warmtepompen: 'Warmtepomp',
  ll: 'Lucht-luchtwarmtepomp', lw: 'Lucht-waterwarmtepomp', airco: 'Airco', wpb: 'Warmtepompboiler', 'wp boiler': 'Warmtepompboiler', wpboiler: 'Warmtepompboiler', 'wp boilers': 'Warmtepompboiler', warmtepompboilers: 'Warmtepompboiler',
  zb: 'Zonneboiler', zonneboiler: 'Zonneboiler', zonneboilers: 'Zonneboiler', zo: 'Zonnepanelen', bat: 'Thuisbatterij', batt: 'Thuisbatterij', batterij: 'Thuisbatterij', batterijen: 'Thuisbatterij', thuisbatterij: 'Thuisbatterij',
  laadpunt: 'Laadpunt', laadpaal: 'Laadpunt', laadpunten: 'Laadpunt', cv: 'Centrale verwarming', verwarming: 'Verwarming', radiatoren: 'Radiatoren',
  elek: 'Elektriciteit', elektriciteit: 'Elektriciteit', herst: 'Herstelling', herstel: 'Herstelling', herstelling: 'Herstelling', herstellingen: 'Herstelling',
  camera: 'Camerabewaking', cameras: 'Camerabewaking', "camera's": 'Camerabewaking', 'camera bewaking': 'Camerabewaking', mx: 'Camerabewaking', videofoon: 'Videofoon',
  domotica: 'Domotica', ventilatie: 'Ventilatie', sanitair: 'Sanitair', badk: 'Badkamer', badkamer: 'Badkamer', 'rw pomp': 'Regenwaterpomp', technieken: 'Totaalproject technieken', 'totaalprojecten technieken': 'Totaalproject technieken',
  tracker: 'Zonnepanelen tracker', isolatie: 'Isolatie', blowerdoor: 'Blowerdoor', onderhoud: 'Onderhoud', onderhoudscontracten: 'Onderhoudscontract', ontvochtiger: 'Ontvochtiger', bevochtiger: 'Bevochtiger', alarm: 'Alarm',
  ir: 'Infraroodpanelen', afvoer: 'Afvoer', afvoeren: 'Afvoer', bd: 'Blowerdoor', waterontharder: 'Waterontharder', waterontharders: 'Waterontharder', verplaatsen: 'Verplaatsing', stekkerpanelen: 'Stekkerpanelen',
  'epc type a': 'EPC Type A', 'epc type c': 'EPC Type C', 'studie projecten': 'Studie',
};
const kindOf = (w) => KIND[norm(w).replace(/\s+/g, ' ')] || null;
const PRE_WORDS = Object.keys(KIND).sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const PRE_DASH = new RegExp(`^(${PRE_WORDS})\\s*[-–_:]+\\s*`, 'i');
const PRE_SPACE = /^(pv|wp|zb|cv|herst|camera'?s|alarm|isolatie|tracker|blowerdoor)\s+(?=[A-ZÀ-Ý0-9])/i;
/** "Herst - WP - Johan Van den Dooren" -> { kinds: ['Herstelling','Warmtepomp'], name: 'Johan Van den Dooren' } */
function splitName(raw) {
  let n = String(raw || '').replace(/\s+/g, ' ').trim(); const kinds = [];
  for (let i = 0; i < 3; i += 1) {
    const m = PRE_DASH.exec(n) || PRE_SPACE.exec(n); if (!m) break;
    const rest = n.slice(m[0].length).trim(); if (!rest) break;
    const k = kindOf(m[1]); if (k && !kinds.includes(k)) kinds.push(k);
    n = rest;
  }
  const t = /^(.*\S)\s*[-–]\s*(uitbreiding|verwarming|afgewerkt|\d{4}|\d{6,8})$/i.exec(n);
  if (t) return { kinds, name: t[1], tail: t[2] };
  return { kinds, name: n, tail: null };
}
const cleanName = (name) => splitName(name).name;

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const fail = (status, message) => Object.assign(new Error(message), { status });

/** CSV van PowerShell (Export-Csv) -> rijen; met aanhalingstekens en "" binnen velden. */
function parseCsv(text) {
  const rows = []; let field = ''; let row = []; let q = false;
  const t = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i += 1) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { field += '"'; i += 1; } else q = false; } else field += c; continue; }
    if (c === '"') q = true; else if (c === ',' || c === ';') { row.push(field); field = ''; } else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; } else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const head = (rows.shift() || []).map((h) => h.trim());
  return rows.filter((r) => r.length >= head.length && r.some(Boolean)).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

/**
 * Klantmappen uit een NAS-lijst (rijen {FullName, Length}); pure functie, getest.
 * Geeft per klantmap: { source, path (relatief, met \), category, name, files, bytes }.
 */
function customerFolders(rows, source) {
  const map = new Map();
  for (const r of rows || []) {
    const full = String(r.FullName || r.fullName || '');
    const m = /^[A-Za-z]:\\(.*)$/.exec(full) || /^\\\\[^\\]+\\[^\\]+\\(.*)$/.exec(full);
    if (!m || !m[1]) continue;
    let parts = m[1].split('\\').filter(Boolean);
    if (!parts.length) continue;
    const finished = norm(parts[0]) === FINISHED; const prefix = finished ? `${parts[0]}\\` : '';
    if (finished) { parts = parts.slice(1); if (!parts.length) continue; }
    const top = norm(parts[0]);
    if (SKIP_TOP.includes(top) || top.startsWith('.') || /_conflict_/.test(top)) continue;
    let key; let category; let name; let rest;
    if (CATEGORIES.includes(top)) {
      if (parts.length < 2) continue;
      [category, name] = [parts[0], parts[1]]; key = `${prefix}${parts[0]}\\${parts[1]}`; rest = parts.slice(2);
    } else {
      [category, name] = [null, parts[0]]; key = prefix + parts[0]; rest = parts.slice(1);
    }
    const isFile = r.Length !== '' && r.Length != null && /\.[A-Za-z0-9]{1,6}$/.test(parts[parts.length - 1]);
    if (isFile && !rest.length) continue; // los bestand in een categoriemap (bv. een Excel-lijst)
    if (!map.has(key)) map.set(key, { source, path: key, category, name, files: 0, bytes: 0, finished, entries: 0, lastAt: null });
    if (rest.length) map.get(key).entries += 1;
    if (isFile) { const day = isoDay(r.LastWriteTime); const g = map.get(key); if (day && (!g.lastAt || day > g.lastAt)) g.lastAt = day; const f = map.get(key); f.files += 1; f.bytes += Number(r.Length) || 0; }
  }
  // lege mappen in het archief: geen klantmap voor aanmaken
  return [...map.values()].filter((f) => !f.finished || f.entries > 0);
}
/** "15/12/2026 20:37:09" (Belgische pc) of "12/15/2026 8:37:09 PM" -> 'YYYY-MM-DD'; null als het niet duidelijk is. */
function isoDay(v) {
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b(.*)$/.exec(String(v || '')); if (!m) return (/^\d{4}-\d\d-\d\d/.exec(String(v || '')) || [null])[0];
  const us = /[AP]M/i.test(m[4]); const [d, mo] = us ? [m[2], m[1]] : [m[1], m[2]];
  return Number(mo) > 12 ? null : `${m[3]}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

/**
 * Klantmap -> project (pure functie, getest). projects: [{projectId, customer, title, closed}]
 * Score: klantnaam (alle kenmerkende woorden) 80, deel van de naam 30; type past bij de categorie +15, past niet -40; afgewerkt project -10.
 * Automatisch: één project >= 80 en geen tweede >= 60 (een project van een ander type telt niet mee).
 */
function matchFolder(folder, projects) {
  const fkeys = new Set(nameKeys(folder.name.replace(/\b(19|20)\d\d\b/g, ' ')));
  const typeRe = folder.category ? CAT_TYPE[norm(folder.category)] : null;
  const scored = [];
  for (const p of projects) {
    const keys = nameKeys(p.customer);
    if (!keys.length || !fkeys.size) continue;
    const hit = keys.filter((k) => fkeys.has(k)).length;
    let score = hit === keys.length ? 80 : (keys.length >= 2 && hit >= Math.ceil(keys.length / 2) ? 30 : 0);
    if (!score) continue;
    const why = [score === 80 ? 'klantnaam' : 'deel van de naam'];
    if (typeRe) {
      if (typeRe.test(`${p.title || ''}`)) { score += 15; why.push('type past'); } else { score -= 40; why.push('ander type'); }
    }
    if (p.closed) { score -= 10; why.push('afgewerkt'); }
    if (score > 0) scored.push({ projectId: p.projectId, customer: p.customer, title: p.title || null, closed: !!p.closed, score, why });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const auto = !!(top && top.score >= 80 && !(scored[1] && scored[1].score >= 60));
  return { auto, best: top || null, candidates: scored.slice(0, 6) };
}

const flat = (x) => norm(x).replace(/[^a-z0-9]+/g, '');
const sorted = (x) => nameKeys(x).sort().join(' ');
function editOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}
/** Hoogstens één tikfout. In korte namen niet: "Frank Raes" en "Frank Maes" zijn twee klanten. */
function oneOff(a, b) {
  if (flat(a) === flat(b)) return true;
  if (Math.min(flat(a).length, flat(b).length) >= 14 && editOne(flat(a), flat(b))) return true;
  const [p, q] = [a, b].map((x) => norm(x).split(/[^a-z0-9]+/).filter(Boolean));
  if (p.length !== q.length) return false;
  const diff = p.map((w, i) => [w, q[i]]).filter(([v, w]) => v !== w);
  return diff.length === 1 && Math.min(...diff[0].map((w) => w.length)) >= 5 && diff[0][0][0] === diff[0][1][0] && editOne(...diff[0]);
}
/** Zoeklijst van de gekende klanten. */
function customerIndex(names) {
  const uniq = new Map(); for (const c of names) if (c && !uniq.has(flat(c))) uniq.set(flat(c), c); // "DAVID TAS" en "David Tas" zijn één klantmap
  return [...uniq.values()].map((c) => ({ c, flat: flat(c), keys: new Set(nameKeys(c)), sorted: sorted(c) }));
}
/** Welke gekende klant is dit? Enkel als er precies één past; null = onbekend, false = er passen er meer. */
function resolveCustomer(name, index) {
  const f = flat(name); const keys = nameKeys(name); const s = sorted(name);
  if (!f) return null;
  const tests = [
    (x) => x.flat === f || (s && x.sorted === s),
    (x) => oneOff(x.c, name),
    (x) => keys.length >= 2 && keys.every((k) => x.keys.has(k)), // "Dirk Podevijn" -> "Dirk en Geertrui Podevijn - Dernau"
    (x) => x.keys.size >= 2 && [...x.keys].every((k) => keys.includes(k)), // "Sofie Vanooteghem - Garage"
  ];
  for (const t of tests) { const hit = index.filter(t); if (hit.length === 1) return hit[0].c; if (hit.length > 1) return false; }
  return null;
}
/**
 * Mapnaam onder de klant als er geen project bij hoort, zonder de afkortingen van de NAS:
 * "PV - Alain Blommaert" -> "Zonnepanelen", "PV - Hilde Eeckhout - Kinderopvang" -> "Zonnepanelen - Kinderopvang".
 */
function customerSubfolder(folder, customer) {
  if (customer === NO_CUSTOMER) return folder.name;
  const { kinds, name, tail } = splitName(folder.name); const known = new Set(nameKeys(customer));
  const all = [...new Set([folder.category ? kindOf(folder.category) || folder.category : null, ...kinds].filter(Boolean))];
  // "Herstelling" + "Warmtepomp" zegt iets; "Totaalproject technieken" + "Technieken" niet
  const extra = oneOff(name, customer) ? [] : name.split(/\s+[-–]\s+/).filter((seg) => nameKeys(seg).length && !nameKeys(seg).every((k) => known.has(k)) && !oneOff(seg, customer));
  if (tail) extra.push(tail);
  const shared = [...known].some((k) => nameKeys(name).includes(k)); const whole = extra.length > 0 && extra[0] === name;
  // andere naam dan de klant ("Beekstraat - Lierde" onder Arne): de naam van de NAS bewaren, anders is ze niet meer te herkennen
  const useful = !extra.length ? [] : !shared || (whole && !all.length) ? [name, ...(tail ? [tail] : [])] : whole ? (tail ? [tail] : []) : extra;
  return `${[...all, ...useful].join(' - ') || 'Algemeen'}${folder.finished ? ' (afgewerkt)' : ''}`;
}
/** Waar gaat deze rij naartoe? { projectId } | { customer } | null */
function targetOf(f) {
  if (f.decision === 'skip') return null;
  if (f.decision === 'customer') return { customer: f.target_customer };
  const pid = f.chosen_project_id || f.auto_project_id;
  if (pid) return { projectId: pid };
  return f.auto_customer ? { customer: f.auto_customer } : null;
}

/** Sorteerregels gewijzigd? Mappen waar nog iets in 00 Van NAS bleef, komen dan opnieuw aan de beurt. */
const SORT_RULES = 2;
const needsSort = (f) => !f.sorted_at || (((f.sort_result || {}).kept || 0) > 0 && ((f.sort_result || {}).rules || 1) < SORT_RULES);

/** In welke submap van het dossier hoort een bestand? (pure functie, getest) */
function sortTarget(fileName, { category = null, folderName = '' } = {}, subfolders = []) {
  const n = norm(fileName);
  const ext = (n.match(/\.([a-z0-9]{1,6})$/) || [])[1] || '';
  const pick = (re, fallback) => subfolders.find((s) => re.test(norm(s))) || fallback;
  const tech = pick(/^02|technisch|plan/, null);
  const fotos = pick(/^03|foto/, null);
  const keuring = pick(/^04|keuring|arei/, null);
  const facturen = pick(/^05|factu/, null);
  const offerte = pick(/^01|offerte|bestelling/, null);
  const docs = pick(/^06|documentatie|handleiding/, null);
  const base = n.replace(/\.[a-z0-9]{1,6}$/, '');
  const cat = norm(category);
  const fkeys = nameKeys(folderName);
  const startsWithCustomer = fkeys.length && nameKeys(base).slice(0, fkeys.length).join(' ') === fkeys.join(' ');
  if (/factu(u)?r|creditnota|\bcn\b/.test(base)) return facturen;
  if (/offerte|prijs/.test(base)) return offerte;
  if (/keuring|arei|keuringsverslag|eandis|fluvius-?aanvraag/.test(base)) return keuring;
  if (/handleiding|manual|datasheet|data sheet|fiche technique|installatiehandleiding|garantie/.test(base)) return docs;
  if (ext === 'pdf' && startsWithCustomer && (cat === 'pv' || /warmtepomp|wp/.test(cat))) return tech; // PV-ontwerp (Sunny Design) / Mitsubishi-uitvoering
  if (/opstelling|ontwerp|stringplan|legplan|plan|schema|eendraad|situatie|grondplan|snede|tekening|design/.test(base) || ['dwg', 'dxf', 'trik', 'skp'].includes(ext)) return tech;
  if (['jpg', 'jpeg', 'png', 'heic', 'gif', 'webp', 'mp4', 'mov', 'avi'].includes(ext)) return fotos;
  if (ext === 'pdf' && (/[ _-]pdf$/.test(base) || /^batt?\s*-/.test(base))) return tech; // schema uit Trikker: "BAT - naam PDF.pdf"
  if (/fundering|gevels?\b|verdieping|gelijkvloers|bestaande[ _]toestand|doorsnede/.test(base)) return tech;
  return null; // blijft in 00 Van NAS
}

/**
 * In welke submap hoort een hele map van de NAS (bv. "Foto's", "Plannen", "Keuringsverslagen")? Pure functie, getest.
 * null = een eigen indeling (gebouw, techniek, deelproject): die map blijft als geheel in 00 Van NAS.
 */
const FOLDER_KINDS = [
  [/^03|foto/, /^(\d+\s*)?(foto'?s?|fotos|beelden|video'?s?|werffoto'?s?|luchtfoto'?s?)( .*)?$/],
  [/^02|technisch|plan/, /^(\d+\s*)?(plan(nen|s)?|grondplan(nen)?|(elektrische? )?schema'?s?|tekeningen|technisch(e tekeningen|e plannen)?|ontwerp(en)?|autocad|dwg)( .*)?$/],
  [/^04|keuring|arei/, /^(\d+\s*)?(keuring(en|sverslag(en)?)?|arei)( .*)?$/],
  [/^05|factu/, /^(\d+\s*)?(factu(u)?r(en|atie)?|creditnota'?s?)( .*)?$/],
  [/^01|offerte|bestelling/, /^(\d+\s*)?(offertes?|bestelling(en)?|orderbevestiging(en)?|prijs(aan)?vra(a)?g(en)?)( .*)?$/],
  [/^06|documentatie|handleiding/, /^(\d+\s*)?(documentatie|handleiding(en)?|manuals?|datasheets?|technische fiches?|garantie)( .*)?$/],
];
// map per techniek (Elektriciteit, Sanitair, "Verwarming - Koeling"): als geheel naar Technisch & plannen (Steven, 31/12/2026).
// Enkel als de naam uit niets anders bestaat: "PV - Eric De Koekelaere" is een klant, geen techniek.
const TECH = /^(elektriciteit|elektra|elektrisch|sanitair|ventilatie|verwarming|vloerverwarming|muurverwarming|centrale|cv|warmtepomp(en)?|warmtepompboiler|wp|zonnepanelen|pv|zonneboilers?|zb|airco|koeling|domotica|knx|laadpa(al|len)|laadpunt(en)?|(thuis)?batterij(en)?|videofonie|technieken|regenwater(afvoer)?|afvoer|riolering|waterverzachters?|waterbehandeling|isolatie|audio|video|data|netwerk|verlichting|gas|gashaard|houtcassette|zwembad|lastenboek(en)?|hvac|perslucht|cameras?|ip|branddetectie|alarm(installatie)?|wand?verww?arming|geothermie|regenwaterpomp|laadstation|energiebeheer|verlichtingsarmaturen|ll|lw|lucht|water|luchtlucht(wp)?|luchtwater|elek|elektricteit|elektrciteit|warmtpeomp|en)$/;
function sortFolderTarget(name, subfolders = []) {
  const n = norm(name).replace(/[\u2018\u2019`´]/g, "'").trim();
  const hit = FOLDER_KINDS.find(([, re]) => re.test(n));
  if (hit) return subfolders.find((s) => hit[0].test(norm(s))) || null;
  const words = n.split(/[\s,&+/_()-]+/).filter((w) => w && !/^\d+$/.test(w));
  return (words.some((w) => w !== 'en') && words.every((w) => TECH.test(w)) && subfolders.find((s) => FOLDER_KINDS[1][0].test(norm(s)))) || null;
}

/**
 * Alle mappen in één keer koppelen (pure functie, getest). ctx.projects zoals bij matchFolder, met closedAt = besteldatum.
 *  1. zeker project -> in dat project (een archiefmap die ouder is dan de bestelling hoort bij een vroeger werk: dan niet);
 *  2. gekende klant -> eigen map onder de klant;
 *  3. archiefmap in een categorie van een onbekende klant -> nieuwe klantmap, overal onder dezelfde naam;
 *  4. de rest: zelf kiezen.
 */
const addYear = (d, n) => `${Number(d.slice(0, 4)) + n}${d.slice(4)}`;
function matchAll(folders, projects) {
  const index = customerIndex(projects.map((p) => p.customer)); const fresh = new Map();
  return folders.map((f) => {
    const name = cleanName(f.name); const m = matchFolder({ name, category: f.category }, projects);
    if (m.auto && f.finished) {
      const p = projects.find((x) => x.projectId === m.best.projectId);
      if (p && p.orderedAt && f.lastAt && f.lastAt < addYear(p.orderedAt, -1)) m.auto = false;
      if (f.category && !CAT_TYPE[norm(f.category)]) m.auto = false; // totaalproject: niet in één van de projecten steken
    }
    if (m.auto) return { projectId: m.best.projectId, customer: null, isNew: false, candidates: m.candidates };
    const known = resolveCustomer(name, index);
    if (known) return { projectId: null, customer: known, isNew: false, candidates: m.candidates };
    if (known === null && /^epc/i.test(f.category || '') && IS_ADDRESS.test(name)) return { projectId: null, customer: EPC_ADDRESS, isNew: true, candidates: m.candidates };
    if (known === null && f.finished && f.category) {
      const k = sorted(name) || flat(name);
      if (!fresh.has(k)) fresh.set(k, name);
      return { projectId: null, customer: fresh.get(k), isNew: true, candidates: m.candidates };
    }
    return { projectId: null, customer: null, isNew: false, candidates: m.candidates };
  });
}

class NasMigrationService {
  constructor({ pool, documents }) { this.pool = pool; this.documents = documents; }

  async _projects() {
    // ook afgewerkte projecten: een klantmap kan nog bij een (al afgesloten) project horen
    const r = await this.pool.query(`SELECT p.project_id, p.project_title, d.title AS deal_title, d.customer, d.deal_closed_at::text AS ordered_at, COALESCE(p.closed, FALSE) AS closed
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id`);
    return r.rows.map((x) => ({ projectId: x.project_id, customer: x.customer, title: x.project_title || x.deal_title, orderedAt: x.ordered_at || null, closed: x.closed }));
  }

  /** Samenvatting van de NAS-lijst inlezen en koppelen (bestaande keuzes blijven). */
  async importFolders(folders, { user = null } = {}) {
    if (!Array.isArray(folders) || folders.length > 5000) throw fail(400, 'Ongeldige mappenlijst.');
    const clean = folders.filter((f) => f && f.path).map((f) => ({
      source: f.source === 'offertes' ? 'offertes' : 'projecten', path: String(f.path).slice(0, 400), name: String(f.name || String(f.path).split('\\').pop()).slice(0, 200),
      category: f.category ? String(f.category).slice(0, 100) : null, files: Number(f.files) || 0, bytes: Number(f.bytes) || 0, finished: !!f.finished, lastAt: f.lastAt || null }));
    const res = matchAll(clean, await this._projects()); const n = { auto: 0, customer: 0, fresh: 0, doubt: 0, none: 0 };
    for (let i = 0; i < clean.length; i += 1) {
      const f = clean[i]; const m = res[i];
      n[m.projectId ? 'auto' : m.isNew ? 'fresh' : m.customer ? 'customer' : m.candidates.length ? 'doubt' : 'none'] += 1;
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO nas_folders (source, path, category, name, files, bytes, candidates, auto_project_id, imported_by, auto_customer, auto_new, finished, last_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (source, path) DO UPDATE SET category = EXCLUDED.category, name = EXCLUDED.name, files = EXCLUDED.files, bytes = EXCLUDED.bytes, finished = EXCLUDED.finished, last_at = EXCLUDED.last_at,
          candidates = EXCLUDED.candidates, imported_at = now(),
          auto_project_id = CASE WHEN nas_folders.copied_at IS NULL THEN EXCLUDED.auto_project_id ELSE nas_folders.auto_project_id END,
          auto_customer = CASE WHEN nas_folders.copied_at IS NULL THEN EXCLUDED.auto_customer ELSE nas_folders.auto_customer END,
          auto_new = EXCLUDED.auto_new, target_name = CASE WHEN nas_folders.copied_at IS NULL THEN NULL ELSE nas_folders.target_name END`,
      [f.source, f.path, f.category, f.name, f.files, f.bytes, JSON.stringify(m.candidates), m.projectId, user, m.customer, m.isNew, f.finished, f.lastAt]);
    }
    // een verzamelmap die nu per klant ingelezen is (bv. EPC Type A), staat er zelf niet meer als één map in
    const paths = clean.map((f) => f.path); const gone = [];
    for (const x of (await this.pool.query('SELECT id, source, path FROM nas_folders WHERE copied_at IS NULL')).rows) {
      if (clean.some((f, i) => f.source === x.source && paths[i].startsWith(`${x.path}\\`))) gone.push(x.id);
    }
    if (gone.length) await this.pool.query('DELETE FROM nas_folders WHERE id = ANY($1) AND copied_at IS NULL', [gone]);
    return { ok: true, ...n };
  }

  /** Alle rijen met hun mapnaam onder de klant. Twee NAS-mappen met dezelfde naam krijgen een volgnummer; eens in een kopieerplan ligt de naam vast. */
  async _named() {
    const rows = (await this.pool.query('SELECT * FROM nas_folders ORDER BY finished, source, path')).rows; const used = new Set();
    const key = (c, name) => `${norm(c)}/${norm(name)}`;
    for (const f of rows) if (f.target_name && (targetOf(f) || {}).customer) used.add(key(targetOf(f).customer, f.target_name));
    for (const f of rows) {
      const c = (targetOf(f) || {}).customer; if (!c || f.target_name) continue;
      const base = safeName(customerSubfolder(f, c)); let name = base;
      for (let k = 2; used.has(key(c, name)); k += 1) name = / \(afgewerkt\)$/.test(base) ? base.replace(/ \(afgewerkt\)$/, ` ${k} (afgewerkt)`) : `${base} ${k}`;
      used.add(key(c, name)); f.new_name = name;
    }
    return rows;
  }

  async list() {
    const rows = await this._named(); const projects = await this._projects(); const byId = new Map(projects.map((p) => [p.projectId, p]));
    for (const x of rows) { const p = byId.get((targetOf(x) || {}).projectId); if (p) { x.chosen_customer = p.customer; x.chosen_title = p.title; } }
    return {
      items: rows.map((x) => ({
        id: x.id, source: x.source, path: x.path, category: x.category, name: x.name, files: x.files, bytes: Number(x.bytes) || 0,
        candidates: x.candidates, autoProjectId: x.auto_project_id, decision: x.decision, chosenProjectId: x.chosen_project_id,
        projectId: (targetOf(x) || {}).projectId || null, customer: (targetOf(x) || {}).customer || null,
        customerFolder: x.target_name || x.new_name || null, finished: !!x.finished, isNew: x.decision == null && !x.auto_project_id && !!x.auto_new,
        project: (targetOf(x) || {}).projectId && x.chosen_customer ? { customer: x.chosen_customer, title: x.chosen_title } : null,
        copiedAt: x.copied_at, sortedAt: needsSort(x) ? null : x.sorted_at, sortResult: x.sort_result,
      })),
      projects,
    };
  }

  async decide(id, { projectId = null, skip = false, customer = null } = {}, user = null) {
    const row = (await this.pool.query('SELECT id FROM nas_folders WHERE id = $1', [Number(id)])).rows[0];
    if (!row) throw fail(404, 'Map niet gevonden.');
    if (skip) await this.pool.query(`UPDATE nas_folders SET decision = 'skip', chosen_project_id = NULL, decided_by = $2, decided_at = now() WHERE id = $1`, [row.id, user]);
    else if (customer != null) {
      const name = safeName(String(customer).trim(), '');
      if (!name) throw fail(400, 'Geef de naam van de klant.');
      await this.pool.query(`UPDATE nas_folders SET decision = 'customer', target_name = NULL, target_customer = $2, chosen_project_id = NULL, decided_by = $3, decided_at = now() WHERE id = $1`, [row.id, name, user]);
    } else {
      const p = (await this.pool.query('SELECT project_id FROM projects WHERE project_id = $1', [String(projectId || '')])).rows[0];
      if (!p) throw fail(404, 'Project niet gevonden.');
      await this.pool.query(`UPDATE nas_folders SET decision = 'chosen', chosen_project_id = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [row.id, p.project_id, user]);
    }
    return { ok: true };
  }

  /** Meerdere mappen tegelijk: elk een eigen klantmap (none = false) of samen in de verzamelmap zonder klant. */
  async decideMany(ids, { none = false } = {}, user = null) {
    const nums = (ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0); let count = 0;
    for (const f of (await this.pool.query('SELECT * FROM nas_folders WHERE id = ANY($1) AND copied_at IS NULL', [nums])).rows) {
      if (targetOf(f) || f.decision === 'skip') continue;
      // eslint-disable-next-line no-await-in-loop
      await this.decide(f.id, { customer: none ? NO_CUSTOMER : cleanName(f.name) }, user); count += 1;
    }
    return { ok: true, count };
  }

  /** Projectmappen klaarzetten vóór het kopieerplan, in porties (elke aanvraag blijft kort). */
  async prepare({ budgetMs = 45000 } = {}) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    const t0 = Date.now(); const need = [...new Set((await this._named()).filter((f) => !f.copied_at && (targetOf(f) || {}).projectId).map((f) => targetOf(f).projectId))];
    const have = new Set((await this.pool.query('SELECT project_id FROM document_folders WHERE project_id = ANY($1)', [need])).rows.map((x) => x.project_id));
    const todo = need.filter((p) => !have.has(p)); let done = 0;
    for (const p of todo) {
      if (Date.now() - t0 > budgetMs) break;
      await this.documents.ensureProjectFolder(p); done += 1; // eslint-disable-line no-await-in-loop
    }
    return { total: need.length, left: todo.length - done };
  }

  /** Kopieerplan voor het PowerShell-script: per gekoppelde map de doelmap (item-id) in SharePoint. */
  async plan() {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    const { left } = await this.prepare();
    if (left) throw fail(409, `Nog ${left} projectmappen klaar te zetten. Klik opnieuw op "Kopieerplan downloaden".`);
    const { driveId } = await this.documents.drive(); const root = await this.documents._rootFolder();
    const rows = (await this._named()).filter((f) => !f.copied_at && targetOf(f));
    const pf = new Map((await this.pool.query('SELECT project_id, folder_id FROM document_folders WHERE project_id = ANY($1)', [rows.map((f) => targetOf(f).projectId).filter(Boolean)])).rows.map((x) => [x.project_id, x.folder_id]));
    const named = rows.filter((f) => f.new_name);
    if (named.length) await this.pool.query('UPDATE nas_folders f SET target_name = x.name FROM unnest($1::int[], $2::text[]) AS x(id, name) WHERE f.id = x.id', [named.map((f) => f.id), named.map((f) => f.new_name)]);
    const projects = new Map((await this._projects()).map((p) => [p.projectId, p]));
    // het script maakt de submappen zelf aan ("sub"), zo blijft deze aanvraag kort
    const jobs = rows.map((f) => {
      const to = targetOf(f); const box = [INBOX, f.source === 'offertes' ? 'Offerte' : 'Project']; const p = projects.get(to.projectId);
      const sub = to.customer ? [safeName(to.customer, 'Onbekende klant'), f.target_name || f.new_name, ...box] : box;
      return { id: f.id, drive: f.source === 'offertes' ? 'Y' : 'W', source: f.path, targetId: to.customer ? root.id : pf.get(to.projectId), sub,
        target: to.customer ? sub.slice(0, 2).join('/') : `${p ? `${p.customer} / ${p.title || 'project'}` : to.projectId}`, files: f.files, bytes: Number(f.bytes) || 0, archive: !!f.finished };
    });
    return { version: 2, createdAt: new Date().toISOString(), driveId, jobs };
  }

  /** Het script meldt een map als gekopieerd. */
  async markCopied(ids) {
    const nums = (ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length) await this.pool.query('UPDATE nas_folders SET copied_at = now() WHERE id = ANY($1) AND copied_at IS NULL', [nums]);
    return { ok: true, count: nums.length };
  }

  /** Verplaatsen zonder ooit te overschrijven: bestaat de naam al in de doelmap, dan "naam (NAS).pdf". */
  async _moveSafe(g, driveId, it, targetId, taken) {
    const dot = it.folder ? -1 : it.name.lastIndexOf('.'); const base = dot > 0 ? it.name.slice(0, dot) : it.name; const ext = dot > 0 ? it.name.slice(dot) : '';
    const set = taken[targetId] || (taken[targetId] = new Set());
    let name = it.name;
    for (let k = 1; set.has(name.toLowerCase()); k += 1) name = `${base} (NAS${k > 1 ? ` ${k}` : ''})${ext}`;
    await g.request('PATCH', `/drives/${driveId}/items/${it.id}`, { parentReference: { id: targetId }, ...(name !== it.name ? { name } : {}) });
    set.add(name.toLowerCase());
  }

  /** "00 Van NAS" van de gekoppelde projecten sorteren in de vaste submappen (verplaatsen binnen SharePoint). */
  async sort({ max = 40, budgetMs = 45000 } = {}) {
    const t0 = Date.now(); const late = () => Date.now() - t0 > budgetMs;
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    const { driveId } = await this.documents.drive();
    const { subfolders } = await this.documents.getSettings();
    const g = this.documents.graph;
    const rows = (await this._named()).filter((f) => f.copied_at && needsSort(f) && targetOf(f)).slice(0, max); let root = null;
    const out = { folders: 0, moved: 0, kept: 0, errors: [] };
    const listAll = async (id) => {
      const items = []; let url = `/drives/${driveId}/items/${id}/children?$select=id,name,folder,file&$top=200`;
      for (let i = 0; i < 50 && url; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const page = await g.request('GET', url); items.push(...(page.value || [])); url = page['@odata.nextLink'] || null;
      }
      return items;
    };
    for (const f of rows) {
      const to = targetOf(f); if (late()) break;
      const res = { moved: 0, kept: 0, perFolder: {}, rules: SORT_RULES };
      try {
        let folder;
        if (to.customer) {
          /* eslint-disable no-await-in-loop */
          if (!root) root = await this.documents._rootFolder();
          const cust = await this.documents._ensureChild(driveId, root.id, safeName(to.customer, 'Onbekende klant'));
          folder = await this.documents._ensureChild(driveId, cust.id, f.target_name || f.new_name);
          /* eslint-enable no-await-in-loop */
        } else folder = await this.documents.ensureProjectFolder(to.projectId);
        // eslint-disable-next-line no-await-in-loop
        const inbox = await this.documents._ensureChild(driveId, folder.id, INBOX);
        const sub = await this.documents._ensureChild(driveId, inbox.id, f.source === 'offertes' ? 'Offerte' : 'Project');
        const targets = {};
        for (const s of subfolders) {
          // eslint-disable-next-line no-await-in-loop
          targets[s] = (await this.documents._ensureChild(driveId, folder.id, s)).id;
        }
        const taken = {}; // namen die al in de doelmap staan: nooit overschrijven
        for (const [s, tid] of Object.entries(targets)) {
          // eslint-disable-next-line no-await-in-loop
          taken[targets[s]] = new Set((await listAll(tid)).map((x) => x.name.toLowerCase()));
        }
        // losse bestanden één voor één; een submap verhuist als geheel of blijft staan: de eigen indeling
        // (gebouw, techniek, deelproject) blijft altijd bewaard (Steven, 31/12/2026)
        let paused = false;
        {
          // eslint-disable-next-line no-await-in-loop
          for (const it of await listAll(sub.id)) {
            if (late()) { paused = true; break; } // volgende ronde verder: wat verplaatst is, staat niet meer in 00 Van NAS
            const t = it.folder ? sortFolderTarget(it.name, subfolders) : sortTarget(it.name, { category: f.category, folderName: cleanName(f.name) }, subfolders);
            if (!t || !targets[t]) { res.kept += 1; continue; }
            try {
              // eslint-disable-next-line no-await-in-loop
              await this._moveSafe(g, driveId, it, targets[t], taken);
              res.moved += 1; res.perFolder[t] = (res.perFolder[t] || 0) + 1;
            } catch (e) { out.errors.push(`${f.name}/${it.name}: ${e.message}`); }
          }
        }
        out.moved += res.moved;
        if (paused) break;
        out.kept += res.kept;
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE nas_folders SET sorted_at = now(), sort_result = $2 WHERE id = $1', [f.id, JSON.stringify(res)]);
        out.folders += 1;
      } catch (e) { out.errors.push(`${f.name}: ${e.message}`); }
    }
    const left = (await this._named()).filter((f) => f.copied_at && needsSort(f) && targetOf(f)).length;
    console.log(`[nas] ${out.folders} map(pen) gesorteerd: ${out.moved} verplaatst, ${out.kept} in ${INBOX}`);
    return { ...out, left };
  }
}

module.exports = { matchAll, cleanName, splitName, oneOff, resolveCustomer, customerIndex, isoDay, NO_CUSTOMER, customerSubfolder, targetOf, NasMigrationService, parseCsv, customerFolders, matchFolder, sortTarget, sortFolderTarget, INBOX };
