/**
 * Klantnamen van de NAS vergelijken met Teamleader (Steven, 1/1/2027): in SharePoint staat elke klant onder zijn naam in
 * Teamleader, voornaam eerst. Enkel de namen die niet van een project in de cockpit komen, worden nagekeken.
 *
 *  - zeker (zelfde woorden, eventueel in een andere volgorde of met andere hoofdletters): in één klik aangepast;
 *  - twijfel ("Va", "Wouter", een tikfout): zelf toewijzen, de naam zo laten, of bij "_Zonder klant (NAS)" zetten.
 *
 * In SharePoint wordt de klantmap hernoemd. Bestaat de juiste klantmap al, dan verhuizen de projectmappen daarnaartoe:
 * nooit overschrijven, en enkel een lege oude map verdwijnt. Pas daarna worden de dossiers verdeeld (dossierLayout.js).
 */
const N = require('./nasMigration');
const { Mover } = require('./dossierLayout');
const { safeName } = require('./documentService');

const LISTS = [['contacts.list', 'contact'], ['companies.list', 'company']];
const DAY = 24 * 3600e3;
const fail = (status, message) => Object.assign(new Error(message), { status });
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const LEGAL = new Set(['bv', 'bvba', 'nv', 'vzw', 'cv', 'cvba', 'srl', 'sprl', 'sa', 'vof', 'comm', 'commv', 'gcv', 'ebvba']);
const SMALL = new Set(['van', 'de', 'der', 'den', 'het', 'vande', 'vanden', 'vander', 'le', 'la', 'du', 'des', 'en', 'd', 't', 'dhr', 'mevr', 'mr', 'dr', 'st', 'sint']);
const words = (s) => plain(s).replace(/['’`´]/g, '').split(/[^a-z0-9]+/).filter((w) => w && w !== 'en');
const core = (s) => { const w = words(s); const k = w.filter((x) => !LEGAL.has(x)); return k.length ? k : w; };
const keyOf = (c) => String(safeName(c, 'Onbekende klant')).normalize('NFC').toLowerCase();

function lev(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i]; for (let j = 1; j <= b.length; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
/** Hoe goed lijken twee woorden op elkaar (0 = niet)? */
function near(a, b) {
  if (a === b) return 1;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  if (s.length >= 4 && l.startsWith(s)) return 0.85;
  if (s.length < 4 || a[0] !== b[0] || l.length - s.length > 2) return 0;
  const r = 1 - lev(a, b) / l.length; return r >= 0.7 ? r * 0.95 : 0;
}

// ---------- nette schrijfwijze ----------
const TITLES = /^(dhr\.?\s*(&|en)\s*mevr\.?|de heer|mevrouw|dhr\.?|mevr\.?|mr\.?|m)\s+(?=\S)/i;
const TUSSEN = new Set(['de', 'den', 'der', 'het', "'t"]);
const caps = (w) => w.replace(/[^\p{L}]/gu, '').length > 1 && w === w.toUpperCase();
const title = (w) => w.toLowerCase().replace(/(^|[-'’/(])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
/** Welke woorden zijn voornamen? Afgeleid uit de lijst zelf: staat het woord vaker vooraan dan achteraan. */
function givenNames(list) {
  const n = new Map(); const add = (w, i) => { const c = n.get(w) || [0, 0]; c[i] += 1; n.set(w, c); };
  for (const x of list) { if (x.type !== 'contact') continue; const w = words(String(x.name).replace(TITLES, '')); if (w.length > 1) { add(w[0], 0); add(w[w.length - 1], 1); } }
  return (w) => { const c = n.get(plain(w)); return !!c && !SMALL.has(plain(w)) && c[0] >= 2 && c[0] > c[1]; };
}
/** "DE MEULENEIRE PATRICK" -> "Patrick De Meuleneire" (enkel personen; een bedrijf blijft zoals het is, zonder rechtsvorm vooraan). */
function niceName(x, isGiven) {
  const raw = String(x.name || '').replace(/\s+/g, ' ').replace(/^[\s-]+|[\s-]+$/g, ''); if (!raw) return x.name;
  if (x.type !== 'contact') { const w = raw.split(' '); const s = w.length > 1 && LEGAL.has(plain(w[0]).replace(/\./g, '')) ? w.slice(1).join(' ') : raw; return s; }
  let w = raw.replace(TITLES, '').replace(',', '').split(' ');
  if (w.length > 1 && w.every((y) => /^[\p{L}'’.-]+$/u.test(y) && y !== '-' && y.toLowerCase() !== 'en') && !isGiven(w[0]) && isGiven(w[w.length - 1])) w = [w[w.length - 1], ...w.slice(0, -1)];
  return w.map((y, i) => (caps(y) ? (i && /^van$/i.test(w[i - 1]) && TUSSEN.has(y.toLowerCase()) ? y.toLowerCase() : title(y)) : y.toLowerCase() === 'en' ? 'en' : /^\p{Ll}/u.test(y) && !SMALL.has(y) ? title(y) : y)).join(' ');
}

/** Zoekmachine over de Teamleader-klanten [{ type, name, city }] (pure functie, getest). */
function matcher(list, known = new Set()) {
  const isGiven = givenNames(list);
  const exact = new Map(); const joined = new Map(); const byWord = new Map(); const uniq = new Map();
  const put = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); };
  for (const x of list) {
    const k = keyOf(x.name); if (!x.name || uniq.has(k)) continue; // twee fiches met dezelfde naam = één map
    const w = core(x.name); if (!w.length) continue;
    const nice = niceName(x, isGiven);
    // heeft de klant al een map van een project, dan telt die naam
    const e = { ...x, w, nice: known.has(k) && keyOf(nice) !== k ? x.name : nice }; uniq.set(k, e);
    put(exact, [...w].sort().join(' '), e); put(joined, w.join(''), e);
    for (const y of new Set(w)) put(byWord, y, e);
  }
  const weight = (w) => (SMALL.has(w) ? 0.3 : Math.log(1 + uniq.size / ((byWord.get(w) || []).length + 1)) + 0.5);
  const vocab = [...byWord.keys()]; const memo = new Map();
  const similar = (w) => { if (!memo.has(w)) memo.set(w, vocab.map((v) => [v, near(w, v)]).filter((z) => z[1])); return memo.get(w); };
  /** -> { sure: naam | null, candidates: [{ name, type, city }] } */
  const find = (name) => {
    const w = core(name);
    // "Omer" of "Wouter" alleen zegt niets, ook al bestaat er een fiche met enkel dat woord; een bedrijf ("Woodpack") wel
    const ok = (e) => w.length > 1 || e.type === 'company';
    const hits = [...new Set([...(exact.get([...w].sort().join(' ')) || []), ...(joined.get(w.join('')) || [])])].filter(ok);
    const same = hits.find((e) => keyOf(e.name) === keyOf(name)); // de naam staat al zo in Teamleader
    const sure = same || (hits.length === 1 ? hits[0] : hits.length && new Set(hits.map((e) => e.w.join(''))).size === 1 ? hits[0] : null);
    // een bedrijf houdt de (leesbare) naam van de NAS: "De Stoasie", niet "BV De Stoasie"
    // zelfde woorden maar in Teamleader vermoedelijk familienaam eerst ("ROELS ARTHUR"): volgorde van de NAS houden
    const own = name.replace(/^([^,]+),\s*([^,]+)$/, '$2 $1'); // "Bogaert, Pascal"
    const order = sure && sure.type === 'contact' && sure.name === sure.name.toUpperCase() && !known.has(keyOf(sure.name)) && words(own)[0] === words(sure.nice).pop() && words(own)[0] !== words(sure.nice)[0] && !isGiven(words(sure.nice)[0]) && !SMALL.has(words(own)[0]);
    if (order) return { sure: niceName({ type: 'contact', name: own }, isGiven), tl: sure.name, candidates: [] };
    if (sure) return { sure: sure.type === 'company' && !known.has(keyOf(sure.name)) ? name : sure.nice, tl: sure.name, candidates: [] };
    const score = new Map(); const q = w.filter((x) => !SMALL.has(x)); const use = q.length ? q : w; const total = use.reduce((s, x) => s + weight(x), 0) || 1;
    for (const x of use) {
      const best = new Map(); for (const [v, r] of similar(x)) for (const e of byWord.get(v)) best.set(e, Math.max(best.get(e) || 0, r));
      for (const [e, r] of best) score.set(e, (score.get(e) || 0) + r * weight(x));
    }
    const candidates = [...score].map(([e, s]) => [e, s / total - 0.02 * Math.max(0, e.w.length - w.length)]).filter(([, s]) => s >= 0.45)
      .sort((a, b) => b[1] - a[1] || a[0].name.localeCompare(b[0].name)).slice(0, 5).map(([e]) => ({ name: e.nice, type: e.type, city: e.city || null }));
    return { sure: null, candidates: candidates.filter((c, i) => candidates.findIndex((d) => keyOf(d.name) === keyOf(c.name)) === i) };
  };
  const all = [...uniq.values()]; find.names = [...new Map(all.map((e) => [keyOf(e.nice), e.nice])).values()];
  /** Schrijfwijze in Teamleader van een nette naam. */
  find.tl = (nice) => (all.find((e) => keyOf(e.nice) === keyOf(nice)) || {}).name || null;
  return find;
}

/**
 * Naam van de projectmap onder de klant, met wat de naam van de NAS méér zegt dan de klantnaam:
 * "PV - Rebotec - Carlo Loman" onder Rebotec -> "Zonnepanelen - Carlo Loman (afgewerkt)".
 */
function projectName(f, customer) {
  const base = f.target_name || N.customerSubfolder(f, customer); const have = [...words(customer), ...words(base)]; const flat = words(customer).join('');
  const extra = N.cleanName(f.name).split(/\s+/).filter((t) => { const w = words(t); return !w.length || !w.every((x) => have.some((y) => near(x, y)) || LEGAL.has(x)); });
  const rest = extra.join(' ').replace(/^[\s,&–-]+|[\s,&–-]+$/g, '').replace(/(\s[-–])+(?=\s[-–]\s)/g, '');
  const w = words(rest); if (!w.some((x) => !SMALL.has(x)) || flat === words(N.cleanName(f.name)).join('') || N.oneOff(N.cleanName(f.name), customer)) return base;
  const m = /^(.*?)(?: \d{1,2})?( \(afgewerkt\))?$/.exec(base); return `${m[1]} - ${rest}${m[2] || ''}`; // volgnummer is niet meer nodig
}

class NasNameService {
  constructor({ pool, client, documents, dossiers = null }) { Object.assign(this, { pool, client, documents, dossiers }); this._sync = null; this._busy = false; this._memo = null; this._urls = null; }

  // ---------- lijst van Teamleader ----------
  async _state() { const r = (await this.pool.query('SELECT count(*)::int AS n, max(seen_at) AS at FROM tl_customer_names')).rows[0]; return { count: r.n, at: r.at }; }

  /** Alle contacten en bedrijven ophalen op de achtergrond (duurt enkele minuten). */
  refresh() {
    if (this._sync && this._sync.running) return;
    const s = { running: true, count: 0, error: null }; this._sync = s;
    (async () => {
      const t0 = (await this.pool.query('SELECT now() AS t')).rows[0].t;
      /* eslint-disable no-await-in-loop */
      for (const [endpoint, type] of LISTS) {
        for (let page = 1; page <= 400; page += 1) {
          const data = (await this.client.call(endpoint, { page: { size: 100, number: page }, sort: [{ field: 'added_at', order: 'asc' }] })).data || [];
          const rows = data.map((c) => [c.id, String((type === 'company' ? c.name : [c.first_name, c.last_name].filter(Boolean).join(' ')) || '').replace(/\s+/g, ' ').trim(), (c.primary_address || {}).city || null]).filter((r) => r[1]);
          if (rows.length) {
            await this.pool.query(`INSERT INTO tl_customer_names (customer_type, customer_id, name, city) SELECT $1, x.* FROM unnest($2::text[], $3::text[], $4::text[]) x
              ON CONFLICT (customer_type, customer_id) DO UPDATE SET name = EXCLUDED.name, city = EXCLUDED.city, seen_at = now()`, [type, ...[0, 1, 2].map((i) => rows.map((r) => r[i]))]);
          }
          s.count += data.length; if (data.length < 100) break;
        }
      }
      /* eslint-enable no-await-in-loop */
      await this.pool.query('DELETE FROM tl_customer_names WHERE seen_at < $1', [t0]);
      s.finished = true; this._memo = null;
    })().catch((e) => { s.error = e.message; console.warn(`[nas] klantnamen: ${e.message}`); }).finally(() => { s.running = false; });
  }

  async _matcher() {
    const st = await this._state(); const known = new Set((await this.pool.query('SELECT DISTINCT d.customer FROM projects p JOIN deals d ON d.deal_id = p.deal_id')).rows.map((r) => keyOf(r.customer)));
    const tag = `${st.count}/${st.at && new Date(st.at).getTime()}/${known.size}`;
    if (!this._memo || this._memo.tag !== tag) {
      const list = (await this.pool.query('SELECT customer_type AS type, name, city FROM tl_customer_names ORDER BY customer_type DESC, name')).rows;
      this._memo = { tag, match: matcher(list, known), found: new Map() };
    }
    return this._memo;
  }

  // ---------- na te kijken namen ----------
  async _groups() {
    const rows = (await this.pool.query('SELECT * FROM nas_folders ORDER BY path')).rows;
    const known = new Set((await this.pool.query('SELECT DISTINCT d.customer FROM projects p JOIN deals d ON d.deal_id = p.deal_id')).rows.map((r) => keyOf(r.customer)));
    const g = new Map();
    for (const f of rows) {
      const c = (N.targetOf(f) || {}).customer; if (!c || c.startsWith('_') || (known.has(keyOf(c)) && !f.name_checked_at)) continue;
      const k = keyOf(c); if (!g.has(k)) g.set(k, { name: c, rows: [] }); g.get(k).rows.push(f);
    }
    return { groups: [...g.values()], known };
  }

  async _folderUrls() {
    if (!this.documents || !this.documents.configured) return new Map();
    if (this._urls && Date.now() - this._urls.at < 300e3) return this._urls.map;
    const map = new Map();
    try {
      const { driveId } = await this.documents.drive(); const root = await this.documents._rootFolder(); let url = `/drives/${driveId}/items/${root.id}/children?$select=name,webUrl,folder&$top=200`;
      for (let i = 0; i < 50 && url; i += 1) { const p = await this.documents.graph.request('GET', url); for (const x of p.value || []) if (x.folder) map.set(keyOf(x.name), x.webUrl); url = p['@odata.nextLink'] || null; } // eslint-disable-line no-await-in-loop
      this._urls = { at: Date.now(), map };
    } catch (e) { console.warn(`[nas] mappen bekijken: ${e.message}`); }
    return map;
  }

  async list({ names = false } = {}) {
    const st = await this._state(); const sync = this._sync || {};
    if (!sync.running && !sync.error && (!st.at || Date.now() - new Date(st.at).getTime() > DAY)) this.refresh();
    const s = this._sync || {}; const ready = !s.running && st.count > 0;
    const out = { ready, sync: { running: !!s.running, count: s.running ? s.count : st.count, error: s.error || null, at: st.at }, items: [] };
    if (!ready) return out;
    const m = await this._matcher(); const { groups, known } = await this._groups(); const urls = await this._folderUrls();
    for (const g of groups) {
      if (!m.found.has(g.name)) m.found.set(g.name, m.match(g.name));
      const hit = m.found.get(g.name); const checked = g.rows.every((r) => r.name_checked_at); const copied = g.rows.every((r) => r.copied_at);
      out.items.push({
        name: g.name, ids: g.rows.map((r) => r.id), sources: g.rows.map((r) => r.path), before: [...new Set(g.rows.map((r) => r.name_before).filter((x) => x && x !== g.name))],
        tl: hit.tl || null, status: checked ? 'done' : !copied ? 'copying' : hit.sure ? 'sure' : 'doubt', to: checked ? null : hit.sure, candidates: hit.candidates.map((c) => ({ ...c, exists: known.has(keyOf(c.name)) })),
        url: urls.get(keyOf(g.name)) || null,
      });
    }
    if (names) out.names = [...m.match.names].sort((a, b) => a.localeCompare(b));
    return out;
  }

  // ---------- aanpassen ----------
  async _exclusive(fn) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    if (this._busy || (this.dossiers && this.dossiers._busy)) throw fail(409, 'Er is al een verplaatsing bezig (misschien in een ander venster). Probeer straks opnieuw.');
    this._busy = true; if (this.dossiers) this.dossiers._busy = true;
    try { return await fn(); } finally { this._busy = false; if (this.dossiers) this.dossiers._busy = false; this._urls = null; }
  }

  async _mover(until) {
    const { driveId } = await this.documents.drive(); const root = await this.documents._rootFolder(); const { graph } = this.documents;
    const list = async (id) => { const items = []; let url = `/drives/${driveId}/items/${id}/children?$select=id,name,folder,file&$top=200`; for (let i = 0; i < 100 && url; i += 1) { const p = await graph.request('GET', url); items.push(...(p.value || [])); url = p['@odata.nextLink'] || null; } return items; }; // eslint-disable-line no-await-in-loop
    return { w: new Mover({ graph, driveId, until, list }), rootId: root.id };
  }

  /** Zekere namen aanpassen, in porties. */
  async applySure({ budgetMs = 35000 } = {}) {
    const all = (await this.list()).items.filter((x) => x.status === 'sure'); const out = { done: 0, left: 0, errors: [] };
    if (!all.length) return out;
    return this._exclusive(async () => {
      const until = Date.now() + budgetMs; const ctx = await this._mover(until + 20000); let i = 0;
      for (; i < all.length && Date.now() < until; i += 1) {
        try { await this._assign(all[i].ids, all[i].to, null, ctx, all[i].tl); out.done += 1; } catch (e) { out.errors.push(`${all[i].name}: ${e.message}`); } // eslint-disable-line no-await-in-loop
      }
      out.left = all.length - i; return out;
    });
  }

  /** Eén klantmap toewijzen. keep = naam zo laten, none = hoort bij geen klant. */
  async assign(ids, { customer = null, keep = false, none = false } = {}, user = null) {
    const nums = (ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0); if (!nums.length) throw fail(400, 'Geen map gekozen.');
    if (keep) { await this.pool.query('UPDATE nas_folders SET name_checked_at = now(), decided_by = COALESCE($2, decided_by) WHERE id = ANY($1)', [nums, user]); return { ok: true }; }
    const to = none ? N.NO_CUSTOMER : safeName(String(customer || '').trim(), ''); if (!to) throw fail(400, 'Kies een klant.');
    const tl = none ? null : (await this._matcher()).match.tl(to);
    return this._exclusive(async () => { await this._assign(nums, to, user, await this._mover(Date.now() + 55000), tl); return { ok: true }; });
  }

  /* eslint-disable no-await-in-loop */
  async _assign(ids, to, user, { w, rootId }, tl = null) {
    const all = (await this.pool.query('SELECT * FROM nas_folders ORDER BY id')).rows; const rows = all.filter((f) => ids.includes(f.id));
    const from = [...new Set(rows.map((f) => (N.targetOf(f) || {}).customer && keyOf(N.targetOf(f).customer)))];
    if (rows.length !== ids.length || from.length !== 1 || !from[0]) throw fail(409, 'Deze map is intussen gewijzigd. Vernieuw het scherm.');
    if (rows.some((f) => !f.copied_at)) throw fail(409, 'Deze map wordt nog gekopieerd.');
    const here = (key) => all.filter((f) => keyOf((N.targetOf(f) || {}).customer || '') === key && (N.targetOf(f) || {}).customer);
    const toKey = keyOf(to); const whole = here(from[0]).length === rows.length;
    const kids = await w.kids(rootId); const src = kids.get(from[0]); const dst = kids.get(toKey);
    const target = new Map(rows.map((f) => [f.id, f.target_name])); const same = toKey === from[0];
    if (src) {
      const shared = (await this.pool.query('SELECT 1 FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE lower(d.customer) = lower($1) LIMIT 1', [(N.targetOf(rows[0]) || {}).customer])).rows.length > 0;
      const sorted = (await this.pool.query('SELECT 1 FROM document_dossiers WHERE folder_id = $1', [src.id])).rows.length > 0;
      if (!same && (!whole || shared) && sorted) throw fail(409, 'Dit dossier is al verdeeld en bevat ook andere projecten: verplaats deze map met de hand in SharePoint.');
      const rename = same || (whole && !shared && !dst && to !== N.NO_CUSTOMER);
      const box = rename ? src : dst || await w.dir(rootId, [to]); const mine = new Set(rows.map((f) => f.id));
      if (rename && !(same && shared)) await w.moveAs(src, rootId, to);
      const inBox = new Set((await w.kids(box.id)).keys()); if (rename) for (const f of rows) inBox.delete(keyOf(f.target_name || ''));
      const used = new Set([...inBox, ...here(toKey).filter((f) => !mine.has(f.id)).map((f) => keyOf(f.target_name || ''))]);
      const plan = rows.map((f) => { // twee projectmappen met dezelfde naam blijven twee mappen; een verdeeld dossier houdt zijn namen
        const base = safeName(to === N.NO_CUSTOMER ? f.name : sorted ? f.target_name || N.customerSubfolder(f, to) : projectName(f, to)); let name = base;
        for (let k = 2; used.has(keyOf(name)); k += 1) name = / \(afgewerkt\)$/.test(base) ? base.replace(/ \(afgewerkt\)$/, ` ${k} (afgewerkt)`) : `${base} ${k}`;
        used.add(keyOf(name)); return { f, name };
      });
      for (let round = 0; round < 2; round += 1) { // eerst wie een vrije naam krijgt, dan de rest
        for (const x of plan) {
          if (x.ok) continue; const k = await w.kids(src.id); const it = x.it || k.get(keyOf(x.f.target_name || ''));
          if (!it || !it.folder) { x.ok = true; target.set(x.f.id, x.name); continue; }
          x.it = it; const there = (await w.kids(box.id)).get(keyOf(x.name)); if (there && there.id !== it.id && round === 0) continue;
          if (there && there.id !== it.id) throw fail(409, `Er bestaat al een map "${x.name}" bij ${to}.`);
          await w.moveAs(it, box.id, x.name); x.ok = true; target.set(x.f.id, x.name);
        }
      }
      if (!rename) {
        if (whole && !shared) for (const it of [...(await w.kids(src.id)).values()]) await w.move(it, box.id);
        await w.removeIfEmpty(src);
        await this.pool.query('DELETE FROM document_dossiers WHERE folder_id = ANY($1)', [[src.id, box.id]]); // opnieuw verdelen
      }
    }
    await this.pool.query(`UPDATE nas_folders f SET name_before = COALESCE(f.name_before, f.target_customer, f.auto_customer), decision = 'customer', target_customer = $3, target_name = x.name, name_checked_at = now(), name_tl = $5,
      decided_by = COALESCE($4, f.decided_by) FROM unnest($1::int[], $2::text[]) AS x(id, name) WHERE f.id = x.id`, [rows.map((f) => f.id), rows.map((f) => target.get(f.id)), to, user, tl && keyOf(tl) !== toKey ? tl : null]);
  }
  /* eslint-enable no-await-in-loop */
}

module.exports = { NasNameService, matcher, keyOf, niceName, givenNames, projectName };
