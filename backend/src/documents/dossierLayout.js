/**
 * Indeling van een klantdossier in SharePoint (beslissing Steven, 31/12/2026).
 *
 *   Klanten / <klant> /
 *     01 Offerte & bestelling, 02 Algemene plannen, 03 Foto's, 04 As-built …   overkoepelend, één keer per klant
 *     <besteldatum + project> / Technisch & plannen, Keuring & AREI            per project of techniek
 *     Nog te sorteren                                                          wat niet herkend wordt
 *
 *  - Facturen staan in Teamleader, niet hier.
 *  - Heeft een klant verschillende werken (andere besteljaren, afgewerkte projecten van de NAS), dan krijgt elk werk
 *    een eigen submap in de overkoepelende mappen ("2023 Zonnepanelen"): oud en nieuw raken niet door elkaar.
 *
 * DossierService zet bestaande dossiers (oude indeling 01-06 per project, "00 Van NAS") om. Alles gebeurt met verplaatsen
 * binnen SharePoint: nooit overschrijven (naamconflict = "naam (NAS)"), en enkel een LEGE oude map wordt weggehaald.
 * Opnieuw starten mag altijd: wat al goed staat, blijft staan.
 */
const N = require('./nasMigration');

const VERSION = 1;
const LEGACY = { '01 offerte & bestelling': 'offerte', '02 technisch & plannen': 'technisch', "03 foto's": 'foto', '04 keuring & arei': 'keuring', '05 facturen': 'factuur', '06 documentatie & handleidingen': 'asbuilt' };
const LEGACY_NAMES = ['01 Offerte & bestelling', '02 Technisch & plannen', "03 Foto's", '04 Keuring & AREI', '05 Facturen', '06 Documentatie & handleidingen'];
const TODO = 'Nog te sorteren';
const low = (s) => String(s || '').normalize('NFC').toLowerCase();
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Namen van de vaste mappen volgens de instellingen (hernoemen mag, het trefwoord telt). */
function names({ shared = [], subfolders = [] } = {}) {
  const pick = (list, re, def) => list.find((x) => re.test(x)) || def;
  return {
    offerte: pick(shared, /offerte|bestelling/i, '01 Offerte & bestelling'), plannen: pick(shared, /plan/i, '02 Algemene plannen'),
    foto: pick(shared, /foto/i, "03 Foto's"), asbuilt: pick(shared, /as-?built|documentatie|handleiding/i, '04 As-built documentatie & handleidingen'),
    technisch: pick(subfolders, /technisch|plan/i, 'Technisch & plannen'), keuring: pick(subfolders, /keuring|arei/i, 'Keuring & AREI'),
  };
}

/** Nawerk (aanpassing, regie, herstelling, onderhoud): hoort bij het vorige werk, geen apart werk. */
const FOLLOW = /\b(regie|aanpassing|herstel|onderhoud|nazicht|nakijken|interventie|depannage)/i;
const yearOf = (p) => String(p.orderedAt || '').slice(0, 4) || 'zonder datum';
const mains = (projects) => { const m = projects.filter((p) => !FOLLOW.test(p.title || '')); return m.length ? m : projects; };
/** Bij welk werk (besteljaar) hoort dit project? Nawerk telt bij het laatste werk ervoor. */
function workKey(project, projects) {
  const m = mains(projects); const y = yearOf(project); if (m.some((p) => yearOf(p) === y)) return y;
  const years = m.map(yearOf).sort(); return years.filter((x) => x < y).pop() || years[0] || y;
}

/** Welke werken heeft deze klant? projects = [{ title, orderedAt }], rows = gekoppelde NAS-mappen zonder project (pure functie). */
function works(projects, rows) {
  const out = new Map();
  for (const p of mains(projects)) {
    const y = yearOf(p);
    if (!out.has(y)) out.set(y, []); out.get(y).push(p.title);
  }
  for (const r of rows) if (r.finished) out.set(`nas:${low(r.target_name)}`, [r.target_name]);
  if (!projects.length && rows.some((r) => !r.finished)) out.set('lopend', ['Lopend']);
  return out;
}
/** Submap in de overkoepelende mappen voor dit werk; null = de klant heeft maar één werk. */
function bucket(all, key) {
  if (all.size < 2) return null;
  if (key.startsWith('nas:')) return (all.get(key) || [key.slice(4)])[0];
  if (key === 'lopend') return 'Lopend';
  const titles = [...new Set((all.get(key) || []).map((t) => String(t || '').trim()).filter(Boolean))];
  return `${key} ${titles.length === 1 ? titles[0] : 'Bestelling'}`;
}

/** Submap van dit project in de overkoepelende mappen (null = rechtstreeks). */
async function bucketForProject(pool, projectId) {
  const ps = (await pool.query(`SELECT p.project_id, COALESCE(p.project_title, d.title) AS title, d.deal_closed_at::text AS "orderedAt", d.customer FROM projects p JOIN deals d ON d.deal_id = p.deal_id
    WHERE d.customer = (SELECT d2.customer FROM projects p2 JOIN deals d2 ON d2.deal_id = p2.deal_id WHERE p2.project_id = $1)`, [projectId])).rows;
  const me = ps.find((p) => p.project_id === projectId); if (!me) return null;
  const rows = (await pool.query('SELECT finished, target_name, decision, target_customer, auto_customer, chosen_project_id, auto_project_id FROM nas_folders WHERE finished AND (lower(COALESCE(target_customer, auto_customer)) = lower($1) OR lower(name_tl) = lower($1))', [me.customer])).rows.filter((r) => (N.targetOf(r) || {}).customer);
  return bucket(works(ps, rows), workKey(me, ps));
}

/** NAS-map met alles van één klant of werf door elkaar (geen map van één techniek)? */
const isGeneral = (name, category) => /^(totaalproject technieken|algemeen)\b/i.test(String(name || '')) || plain(category) === 'totaalprojecten technieken';

/** Waarmee herkennen we het project van een techniek? */
const TECH_TITLE = [
  [/vloerverwarming/, /vloerverwarming/i], [/warmtepompboiler/, /boiler/i], [/zonneboiler|^zb$/, /zonneboiler/i], [/batterij/, /batterij|opslag/i],
  [/zonnepanelen|^pv$/, /zonnepane|\bpv\b/i], [/warmtepomp|geothermie|\b(ll|lw|wp)\b|warmtpeomp/, /warmtepomp|geotherm/i], [/ventilatie/, /ventilatie/i],
  [/sanitair/, /sanitair/i], [/elektr|elek/, /elektr/i], [/laadpa|laadpunt|laadstation/, /laad(paal|punt|station)/i], [/verzachter|waterbehandeling/, /verzacht|onthard/i],
  [/regenwater/, /regenwater/i], [/domotica|knx/, /domotica|knx|loxone/i], [/airco/, /airco/i], [/camera/, /camera/i],
];
/** Het ene project van deze klant waar deze techniekmap bij hoort; null = geen of meer dan één. projects = [{ projectId, title }] */
function projectForTech(name, projects) {
  const t = TECH_TITLE.find(([re]) => re.test(plain(name))); if (!t) return null;
  const hit = projects.filter((p) => t[1].test(plain(p.title)) && !/regie/i.test(p.title || ''));
  if (hit.length === 1) return hit[0].projectId;
  const inst = hit.filter((p) => /installatie/i.test(p.title)); // "Sanitaire installatie" naast "Sanitaire materialen"
  return inst.length === 1 ? inst[0].projectId : null;
}

/**
 * Waar gaat dit bestand of deze map naartoe? (pure functie, getest)
 * cls = soort volgens de oude submap (null = nog te bepalen); general = map met alles door elkaar.
 * -> { at: 'shared', key } | { at: 'own', key? } | { at: 'tech', name, key, hoist } | { at: 'root' } | { at: 'todo' }
 */
function destination({ name, isFolder, cls = null, category = null, folderName = '' }, general) {
  const n = plain(name); const elek = (key) => (general ? { at: 'tech', name: 'Elektriciteit', key } : { at: 'own', key });
  if (isFolder && N.isTechFolder(name)) return general ? { at: 'tech', name, key: 'technisch', hoist: true } : { at: 'own', key: 'technisch' };
  let c = cls;
  if (!c) { const t = isFolder ? N.sortFolderTarget(name, LEGACY_NAMES) : N.sortTarget(name, { category, folderName }, LEGACY_NAMES); c = t ? LEGACY[low(t)] : null; }
  if (c === 'factuur') return { at: 'shared', key: 'offerte' };
  if (c === 'offerte' || c === 'foto' || c === 'asbuilt') return { at: 'shared', key: c };
  if (c === 'keuring') return elek('keuring');
  if (c === 'technisch') return /schema|eendraad|stringplan|elektr|\.trik$/.test(n) ? elek('technisch') : general ? { at: 'shared', key: 'plannen' } : { at: 'own', key: 'technisch' };
  if (isFolder) return general ? { at: 'root' } : { at: 'own' };
  return /^logbestanden.*\.zip$/.test(n) ? { at: 'own' } : { at: 'todo' };
}

class Late extends Error {}

class DossierService {
  constructor({ pool, documents }) { this.pool = pool; this.documents = documents; this._failed = new Map(); this._busy = false; }

  async _context() {
    const q = async (sql) => (await this.pool.query(sql)).rows;
    const [folders, projects, rows, done] = await Promise.all([
      q('SELECT project_id, folder_id FROM document_folders'),
      q(`SELECT p.project_id, p.project_title, d.title AS deal_title, d.customer, d.deal_closed_at::text AS ordered_at FROM projects p JOIN deals d ON d.deal_id = p.deal_id`),
      q('SELECT id, source, category, name, finished, decision, chosen_project_id, auto_project_id, auto_customer, target_customer, target_name, copied_at, name_checked_at, name_tl FROM nas_folders'),
      q('SELECT folder_id, version, done_at FROM document_dossiers'),
    ]);
    const { safeName } = require('./documentService');
    const alias = new Map(rows.filter((r) => r.name_tl && r.target_customer).map((r) => [low(r.name_tl), r.target_customer]));
    // de andere schrijfwijze telt enkel voor projecten, en niet als er ook een klantmap met de naam van Teamleader zelf is
    for (const r of rows) alias.delete(low((N.targetOf(r) || {}).customer));
    const plainKey = (c) => low(safeName(c, 'Onbekende klant')); const custKey = (c) => plainKey(alias.get(low(c)) || c);
    const group = (list, key) => { const m = new Map(); for (const x of list) { const k = key(x); if (k == null) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
    const ps = projects.map((p) => ({ projectId: p.project_id, title: p.project_title || p.deal_title || '', orderedAt: p.ordered_at, customer: p.customer }));
    const byProject = new Map(ps.map((p) => [p.projectId, p]));
    const nas = rows.map((r) => ({ ...r, to: N.targetOf(r) })).filter((r) => r.to);
    return {
      projectOfFolder: new Map(folders.map((f) => [f.folder_id, f.project_id])), byProject,
      projects: group(ps, (p) => custKey(p.customer)),
      nas: group(nas, (r) => { if (r.to.customer) return plainKey(r.to.customer); const c = (byProject.get(r.to.projectId) || {}).customer; return c ? custKey(c) : null; }),
      done: new Map(done.map((d) => [d.folder_id, d])),
    };
  }

  _pending(c, ctx) {
    const key = low(c.name); const rows = ctx.nas.get(key) || [];
    // klantnaam nog niet vergeleken met Teamleader: eerst de naam, dan pas verdelen
    if (!key.startsWith('_') && !ctx.projects.has(key) && rows.some((r) => r.to.customer && r.copied_at && !r.name_checked_at)) return false;
    const d = ctx.done.get(c.id); if (Date.now() - (this._failed.get(c.id) || 0) < 600e3) return false;
    return !d || d.version < VERSION || rows.some((r) => r.copied_at && new Date(r.copied_at) > new Date(d.done_at));
  }

  /** Dossiers omzetten, in porties (elke aanvraag blijft kort). customer = enkel deze klantmap (proef). */
  async run({ customer = null, budgetMs = 40000 } = {}) {
    if (!this.documents || !this.documents.configured) throw Object.assign(new Error('De documentenkoppeling met SharePoint is niet ingesteld.'), { status: 503 });
    if (this._busy) throw Object.assign(new Error('Het herschikken is al bezig (misschien in een ander venster).'), { status: 409 });
    this._busy = true; const until = Date.now() + budgetMs; const out = { folders: 0, moved: 0, kept: 0, errors: [], left: 0 };
    try {
      const { driveId } = await this.documents.drive(); const settings = await this.documents.getSettings(); const root = await this.documents._rootFolder();
      const ctx = await this._context(); const all = (await this._list(driveId, root.id)).filter((x) => x.folder);
      let todo = all.filter((c) => (customer ? low(c.name) === low(customer) : this._pending(c, ctx)));
      if (customer && !todo.length) throw Object.assign(new Error(`Geen klantmap "${customer}" gevonden.`), { status: 404 });
      const queue = [...todo];
      const worker = async () => {
        while (queue.length && Date.now() < until) {
          const c = queue.shift();
          const w = new Mover({ graph: this.documents.graph, driveId, until, list: (id) => this._list(driveId, id) });
          try {
            const kept = await this._customer(c, ctx, w, names(settings)); // eslint-disable-line no-await-in-loop
            out.folders += 1; out.kept += kept;
            // eslint-disable-next-line no-await-in-loop
            await this.pool.query(`INSERT INTO document_dossiers (folder_id, name, version, done_at, result) VALUES ($1,$2,$3,now(),$4)
              ON CONFLICT (folder_id) DO UPDATE SET name = EXCLUDED.name, version = EXCLUDED.version, done_at = now(), result = EXCLUDED.result`, [c.id, c.name, VERSION, JSON.stringify({ moved: w.moved, kept })]);
            const ids = (ctx.nas.get(low(c.name)) || []).filter((r) => r.copied_at).map((r) => r.id);
            // eslint-disable-next-line no-await-in-loop
            if (ids.length) await this.pool.query('UPDATE nas_folders SET sorted_at = now(), sort_result = $2 WHERE id = ANY($1)', [ids, JSON.stringify({ rules: N.SORT_RULES })]);
          } catch (e) {
            if (!(e instanceof Late)) { this._failed.set(c.id, Date.now()); out.errors.push(`${c.name}: ${e.message}`); console.warn(`[dossiers] ${c.name}: ${e.message}`); }
          }
          out.moved += w.moved;
        }
      };
      await Promise.all([1, 2, 3, 4, 5].map(worker));
      const after = await this._context(); todo = all.filter((c) => this._pending(c, after)); out.left = todo.length;
      console.log(`[dossiers] ${out.folders} klant(en) herschikt, ${out.moved} verplaatst, nog ${out.left}`);
      return out;
    } finally { this._busy = false; }
  }

  async _list(driveId, id) {
    const items = []; let url = `/drives/${driveId}/items/${id}/children?$select=id,name,folder,file&$top=200`;
    for (let i = 0; i < 100 && url; i += 1) { const page = await this.documents.graph.request('GET', url); items.push(...(page.value || [])); url = page['@odata.nextLink'] || null; } // eslint-disable-line no-await-in-loop
    return items;
  }

  /** Eén klantmap omzetten. Geeft terug hoeveel er in "Nog te sorteren" staat. */
  async _customer(c, ctx, w, nm) {
    /* eslint-disable no-await-in-loop */
    const key = low(c.name); const rows = ctx.nas.get(key) || []; const projects = ctx.projects.get(key) || [];
    const kids = [...(await w.kids(c.id)).values()].filter((x) => x.folder);
    if (c.name.startsWith('_')) { // "_EPC op adres", "_Zonder klant (NAS)": elke map blijft op zichzelf, enkel "00 Van NAS" valt weg
      for (const p of kids) {
        if (rows.some((r) => !r.copied_at && low(r.target_name) === low(p.name))) continue;
        await this._unwrap(p, w);
      }
      return 0;
    }
    const all = works(projects, rows.filter((r) => r.to.customer)); const shared = new Set([nm.offerte, nm.plannen, nm.foto, nm.asbuilt, TODO].map(low));
    const latest = mains(projects).map(yearOf).sort().pop();
    const folderOf = new Map(kids.map((k) => [ctx.projectOfFolder.get(k.id), k])); // project -> map
    const techPlace = async (name, k) => {
      const pid = projectForTech(name, projects.filter((p) => folderOf.has(p.projectId)));
      const base = pid ? folderOf.get(pid) : await w.dir(c.id, [name]);
      return w.dir(base.id, [nm[k]]);
    };
    for (const p of kids) {
      if (shared.has(low(p.name))) continue;
      const pid = ctx.projectOfFolder.get(p.id) || null; const mine = rows.filter((r) => (pid ? r.to.projectId === pid : r.to.customer && low(r.target_name) === low(p.name)));
      const subs = await w.kids(p.id); const old = [...subs.values()].filter((x) => x.folder && LEGACY[low(x.name)]); const inbox = subs.get(low(N.INBOX));
      if (!pid && !mine.length && !old.length && !inbox) continue; // zelf gemaakte map: niet aankomen
      const waiting = mine.some((r) => !r.copied_at); const row = mine[0] || {};
      const general = isGeneral(pid ? null : p.name, row.category);
      const work = pid ? workKey(ctx.byProject.get(pid) || {}, projects) : row.finished ? `nas:${low(row.target_name)}` : latest || 'lopend';
      const sub = bucket(all, work);
      const place = async (d) => { // map (id) waar iets naartoe moet
        if (d.at === 'shared') return w.dir(c.id, [nm[d.key], sub]);
        if (d.at === 'todo') return w.dir(c.id, [TODO, sub]);
        if (d.at === 'tech') return techPlace(d.name, d.key);
        if (d.at === 'root') return c;
        return d.key ? w.dir(p.id, [nm[d.key]]) : p;
      };
      const each = async (from, cls) => {
        for (const it of [...(await w.kids(from.id)).values()]) {
          const d = destination({ name: it.name, isFolder: !!it.folder, cls, category: row.category, folderName: N.cleanName(row.name || c.name) }, general);
          const to = await place(d);
          if (d.hoist) await w.mergeInto(it, to.id); else await w.move(it, to.id);
        }
        await w.removeIfEmpty(from);
      };
      for (const o of old) {
        const cls = LEGACY[low(o.name)]; const empty = !(await w.kids(o.id)).size;
        if (empty && (cls === 'factuur' || !pid)) { await w.removeIfEmpty(o); continue; }
        if (cls === 'technisch' || cls === 'keuring') { if (general && !empty) await each(o, cls); else await w.moveAs(o, p.id, nm[cls]); continue; }
        const k = cls === 'factuur' ? 'offerte' : cls;
        if (empty || !sub) await w.moveAs(o, c.id, nm[k]); else await w.moveAs(o, (await w.dir(c.id, [nm[k]])).id, sub);
      }
      if (inbox && !waiting) {
        for (const box of [...(await w.kids(inbox.id)).values()]) { if (box.folder && /^(project|offerte)$/i.test(box.name)) await each(box, /^offerte$/i.test(box.name) ? 'offerte' : null); }
        if ((await w.kids(inbox.id)).size) await each(inbox, null); else await w.removeIfEmpty(inbox);
      }
      if (pid) await w.dir(p.id, [nm.technisch]).then(() => w.dir(p.id, [nm.keuring]));
      else if (!waiting) await w.removeIfEmpty(p);
    }
    for (const k of ['offerte', 'plannen', 'foto', 'asbuilt']) {
      const top = await w.dir(c.id, [nm[k]]);
      // toch maar één werk: een eerder gemaakte submap "2025 Bestelling" is dan overbodig
      if (all.size < 2) for (const x of [...(await w.kids(top.id)).values()]) if (x.folder && /^\d{4} Bestelling$/.test(x.name)) await w.mergeInto(x, top.id);
    }
    const todo = (await w.kids(c.id)).get(low(TODO)); let kept = 0;
    if (todo) for (const x of (await w.kids(todo.id)).values()) kept += x.folder ? (await w.kids(x.id)).size : 1;
    return kept;
    /* eslint-enable no-await-in-loop */
  }

  async _unwrap(p, w) {
    const inbox = (await w.kids(p.id)).get(low(N.INBOX)); if (!inbox) return;
    /* eslint-disable no-await-in-loop */
    for (const box of [...(await w.kids(inbox.id)).values()]) {
      if (box.folder && /^(project|offerte)$/i.test(box.name)) { for (const it of [...(await w.kids(box.id)).values()]) await w.move(it, p.id); await w.removeIfEmpty(box); } else await w.move(box, p.id);
    }
    /* eslint-enable no-await-in-loop */
    await w.removeIfEmpty(inbox);
    for (const o of [...(await w.kids(p.id)).values()]) if (o.folder && LEGACY[low(o.name)]) await w.removeIfEmpty(o); // eslint-disable-line no-await-in-loop
  }
}

/** Verplaatsen binnen SharePoint met een lokaal beeld van de mappen (minder oproepen). */
class Mover {
  constructor({ graph, driveId, until, list }) { Object.assign(this, { graph, driveId, until, list, cache: new Map(), parent: new Map(), moved: 0 }); }

  _tick() { if (Date.now() > this.until) throw new Late('tijd op'); }

  /** Inhoud van een map: Map(naam in kleine letters -> item). */
  async kids(id) {
    if (!this.cache.has(id)) {
      const m = new Map(); for (const x of await this.list(id)) {
        m.set(low(x.name), x); this.parent.set(x.id, id);
        if (x.folder && x.folder.childCount === 0 && !this.cache.has(x.id)) this.cache.set(x.id, new Map()); // leeg: niet apart ophalen (removeIfEmpty kijkt altijd vers na)
      }
      this.cache.set(id, m);
    }
    return this.cache.get(id);
  }

  /** Map op dit pad (ontbrekende aanmaken). Lege stukken worden overgeslagen. */
  async dir(parentId, segs) {
    let cur = { id: parentId };
    /* eslint-disable no-await-in-loop */
    for (const s of segs.filter(Boolean)) {
      const { safeName } = require('./documentService'); const name = safeName(s); const k = await this.kids(cur.id); let x = k.get(low(name));
      if (!x) {
        this._tick();
        x = await this.graph.request('POST', `/drives/${this.driveId}/items/${cur.id}/children`, { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
        k.set(low(name), x); this.parent.set(x.id, cur.id); this.cache.set(x.id, new Map());
      }
      cur = x;
    }
    /* eslint-enable no-await-in-loop */
    return cur;
  }

  async _patch(it, toId, name) {
    this._tick(); const from = this.parent.get(it.id); if (from === toId && it.name === name) return;
    const target = await this.kids(toId);
    await this.graph.request('PATCH', `/drives/${this.driveId}/items/${it.id}`, { ...(from !== toId ? { parentReference: { id: toId } } : {}), ...(name !== it.name ? { name } : {}) });
    if (this.cache.has(from)) this.cache.get(from).delete(low(it.name));
    it.name = name; target.set(low(name), it); this.parent.set(it.id, toId); this.moved += 1;
  }

  /** Bestand of map verplaatsen. Bestaat de naam: mappen samenvoegen, bestanden krijgen "(NAS)". */
  async move(it, toId) {
    if (this.parent.get(it.id) === toId) return;
    if (it.folder) { await this.moveAs(it, toId, it.name); return; }
    const k = await this.kids(toId); const dot = it.name.lastIndexOf('.'); const base = dot > 0 ? it.name.slice(0, dot) : it.name; const ext = dot > 0 ? it.name.slice(dot) : '';
    let name = it.name; for (let i = 1; k.has(low(name)); i += 1) name = `${base} (NAS${i > 1 ? ` ${i}` : ''})${ext}`;
    await this._patch(it, toId, name);
  }

  /** Map verplaatsen onder een (nieuwe) naam; bestaat die al, dan de inhoud samenvoegen. */
  async moveAs(folder, toId, name) {
    const { safeName } = require('./documentService'); const as = safeName(name); const there = (await this.kids(toId)).get(low(as));
    if (!there || there.id === folder.id) { await this._patch(folder, toId, as); return; }
    if (!there.folder) { await this._patch(folder, toId, `${as} (map)`); return; }
    await this.mergeInto(folder, there.id);
  }

  async mergeInto(folder, toId) {
    if (folder.id === toId) return;
    for (const it of [...(await this.kids(folder.id)).values()]) await this.move(it, toId); // eslint-disable-line no-await-in-loop
    await this.removeIfEmpty(folder);
  }

  /** Enkel weghalen als de map echt leeg is: vers nagekeken in SharePoint, niet in het lokale beeld. */
  async removeIfEmpty(folder) {
    if ((await this.kids(folder.id)).size) return false;
    this._tick(); if ((await this.list(folder.id)).length) { this.cache.delete(folder.id); return false; }
    await this.graph.request('DELETE', `/drives/${this.driveId}/items/${folder.id}`);
    const from = this.parent.get(folder.id); if (this.cache.has(from)) this.cache.get(from).delete(low(folder.name));
    this.cache.delete(folder.id); return true;
  }
}

module.exports = { DossierService, Mover, bucketForProject, destination, works, workKey, bucket, projectForTech, isGeneral, names, TODO, LEGACY_NAMES };
