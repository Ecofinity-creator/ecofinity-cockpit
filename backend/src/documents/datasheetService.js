/**
 * Datasheets automatisch in de klantdossiers.
 *
 * Bron: de bestanden in de map "Handleidingen", geordend als Leveranciers / merk (1/1/2027, Steven). "Machines" en "Producten" (eigen
 * gereedschap, veiligheidsfiches) tellen niet mee. De cockpit herkent het toestel
 * aan de bestandsnaam, of aan herkenningswoorden die bij het bestand ingevuld zijn, in het materiaal van de aanvaarde offerte.
 * Doel: de as-builtmap van de klant (bij meerdere werken de submap van dat werk).
 *
 *  - overview(): proeflijst, schrijft niets;
 *  - run(): kopieert wat nog ontbreekt, overschrijft nooit; wat ooit gekopieerd werd en nadien verwijderd is, komt niet terug;
 *  - tick(): gewone ronde, kopieert enkel als "automatisch" aanstaat (standaard uit).
 */
const { graphError } = require('../m365/graphClient');
const { workLines } = require('../projects/materialFicheService');
const { pickAcceptedQuotation } = require('../billing/billingPlan');
const M = require('./datasheetMatch');
const S = require('./datasheetSources');

/** Merkmap volgens het begin van de bestandsnaam. Onbekend merk: het bestand blijft los staan (niet gokken). */
const BRANDS = ['Alpha ESS', 'Atlantic', 'BYD', 'Chint', 'ClickFit', 'Daikin', 'Easee', 'Enphase', 'Fronius', 'Growatt', 'Hikvision', 'Huawei', 'Jinko', 'LG', 'Loxone', 'Mitsubishi Electric', 'Niko', 'Osda', 'Panasonic', 'QCells', 'Renson', 'Samsung', 'Shelly',
  'SMA', 'Smappee', 'SolarEdge', 'Teltonika', 'Trina', 'Vaillant', 'Vasco', 'Victron', 'Viessmann', 'Wallbox', 'Zehnder'];
const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const brandOf = (name) => BRANDS.find((b) => { const words = String(name).split(/[\s_-]+/); return [1, 2].some((n) => flat(words.slice(0, n).join('')) === flat(b)); }) || (/^alphaess/.test(flat(name)) ? 'Alpha ESS' : null);
/** Hoofdmap voor alle merken; eigen machines staan ernaast in "Machines". */
const SUPPLIERS = 'Leveranciers';
const isSuppliers = (n) => String(n).trim().toLowerCase() === SUPPLIERS.toLowerCase();
/** Mappen met documenten van eigen machines en producten: horen nooit in een klantdossier. */
const NOT_FOR_CLIENT = /^(machines?|gereedschap|producten|veiligheid)/i;

const KEY = 'datasheets';
const INDEX_KEY = 'datasheets_index';
const MAX_PDF = 30 * 1024 * 1024;
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; EcofinityCockpit/1.0; +https://ecofinity.eu)' };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class DatasheetService {
  constructor({ pool, client, documents, manuals, wait = 1000, fetchImpl = null, catalog = S.CATALOG, sites = S.SITES }) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a)); this.catalog = catalog.filter(Boolean); this.sites = sites;
    this.pool = pool; this.client = client; this.documents = documents; this.manuals = manuals; this.wait = wait; this._busy = false; this._filling = false;
  }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [KEY]);
    return { auto: !!((r.rows[0] && r.rows[0].value) || {}).auto };
  }

  async setAuto(on) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [KEY, JSON.stringify({ auto: on === true })]);
    return this.getSettings();
  }

  async setTerms(fileId, terms, author) {
    if (!/^[A-Za-z0-9!_-]{5,100}$/.test(String(fileId || ''))) throw graphError(400, 'Ongeldig bestand.');
    const t = String(terms || '').replace(/\s*\n\s*/g, ', ').trim().slice(0, 800);
    if (t && !M.compile(t).length) throw graphError(400, 'Gebruik herkenningswoorden van minstens 3 tekens.');
    if (!t) await this.pool.query('DELETE FROM datasheet_terms WHERE file_id = $1', [fileId]);
    else await this.pool.query('INSERT INTO datasheet_terms (file_id, terms, updated_by) VALUES ($1,$2,$3) ON CONFLICT (file_id) DO UPDATE SET terms = EXCLUDED.terms, updated_by = EXCLUDED.updated_by, updated_at = now()', [fileId, t, author || null]);
    return { ok: true };
  }

  /** Alle bestanden onder Handleidingen die in een klantdossier mogen: los in de hoofdmap of onder Leveranciers / merk. */
  async _items() {
    const { driveId } = await this.manuals.drive(); const root = await this.manuals._rootFolder(); const out = [];
    let level = [{ id: root.id, brand: null }];
    for (let d = 0; d < 5 && level.length; d += 1) {
      const next = [];
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(level.map(async (f) => { for (const i of await this.manuals._children(driveId, f.id)) {
        if (i.file) out.push({ ...i, brand: f.brand });
        else if (i.folder && i.folder.childCount !== 0 && !(d === 0 && NOT_FOR_CLIENT.test(i.name))) next.push({ id: i.id, brand: f.brand || (d === 0 && isSuppliers(i.name) ? null : i.name) });
      } }));
      level = next;
    }
    return { driveId, rootId: root.id, items: out };
  }

  /** Map van een merk: Leveranciers / merk (zonder merk: Leveranciers zelf), aanmaken als ze nog niet bestaat. */
  async _brandDir(driveId, rootId, brand) {
    const top = await this.manuals._ensureChild(driveId, rootId, SUPPLIERS);
    return brand ? this.manuals._ensureChild(driveId, top.id, brand) : top;
  }

  /** Merkmappen onder Leveranciers zetten en losse bestanden in de map van hun merk. Enkel verplaatsen (zelfde bestand, dus QR-codes en herkenning blijven), nooit overschrijven. */
  async organize() {
    const { driveId, rootId, items } = await this._items(); const out = { moved: 0, folders: 0, left: [], errors: [] }; const dirs = new Map();
    const loose = (await this.manuals._children(driveId, rootId)).filter((x) => x.folder && BRANDS.some((b) => flat(b) === flat(x.name)));
    if (loose.length) {
      const top = await this._brandDir(driveId, rootId, null); const have = new Set((await this.manuals._children(driveId, top.id)).map((x) => x.name.toLowerCase()));
      for (const x of loose) {
        if (have.has(x.name.toLowerCase())) { out.errors.push(`Map ${x.name} bestaat al onder ${SUPPLIERS}`); continue; } // eslint-disable-line no-continue
        try { await this.manuals.graph.request('PATCH', `/drives/${driveId}/items/${x.id}`, { parentReference: { id: top.id } }); out.folders += 1; } catch (e) { out.errors.push(`${x.name}: ${e.message}`); } // eslint-disable-line no-await-in-loop
      }
    }
    for (const i of items.filter((x) => !x.brand)) {
      const brand = brandOf(i.name);
      if (!brand) { out.left.push(i.name); continue; } // eslint-disable-line no-continue
      try {
        /* eslint-disable no-await-in-loop */
        if (!dirs.has(brand)) { const dir = await this._brandDir(driveId, rootId, brand); dirs.set(brand, { id: dir.id, have: new Set((await this.manuals._children(driveId, dir.id)).map((x) => x.name.toLowerCase())) }); }
        const dir = dirs.get(brand);
        if (dir.have.has(i.name.toLowerCase())) { out.errors.push(`${i.name}: staat al in ${brand}`); continue; } // eslint-disable-line no-continue
        await this.manuals.graph.request('PATCH', `/drives/${driveId}/items/${i.id}`, { parentReference: { id: dir.id } });
        /* eslint-enable no-await-in-loop */
        dir.have.add(i.name.toLowerCase()); out.moved += 1;
      } catch (e) { out.errors.push(`${i.name}: ${e.message}`); }
    }
    if (out.moved || out.folders) { this.manuals._tree = null; this.manuals._walks = null; console.log(`[datasheets] ${out.moved} bestanden en ${out.folders} merkmappen geordend`); }
    return out;
  }

  /** Bestanden uit Handleidingen, met hun herkenningswoorden. */
  async files() {
    const { items } = await this._items();
    const own = new Map((await this.pool.query('SELECT file_id, terms FROM datasheet_terms')).rows.map((r) => [r.file_id, r.terms]));
    return items.map((i) => { const auto = M.defaultTerms(i.name); const terms = own.get(i.id) || auto; return { id: i.id, name: i.name, brand: i.brand, terms, own: own.has(i.id), auto, re: M.compile(terms) }; })
      .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
  }

  /* ---------- materiaal uit de offertes (bewaard, zodat een ronde geen honderden aanvragen aan Teamleader kost) ---------- */
  async _todoDeals() {
    return (await this.pool.query(`SELECT DISTINCT p.deal_id FROM projects p LEFT JOIN deal_materials m ON m.deal_id = p.deal_id
      WHERE NOT p.closed AND p.deal_id IS NOT NULL AND (m.deal_id IS NULL OR m.fetched_at < now() - (CASE WHEN m.work IS NULL THEN interval '1 day' ELSE interval '14 days' END))`)).rows.map((r) => r.deal_id);
  }

  async fill(max = 15) {
    if (!this.client || this._filling) return { done: 0, left: null, busy: this._filling };
    this._filling = true; let done = 0;
    try {
      const todo = await this._todoDeals();
      for (const id of todo.slice(0, max)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const deal = (await this.client.call('deals.info', { id })).data || {};
          const qs = [];
          // eslint-disable-next-line no-await-in-loop
          for (const q of deal.quotations || []) qs.push((await this.client.call('quotations.info', { id: q.id })).data);
          // eslint-disable-next-line no-await-in-loop
          await this._save(id, workLines(pickAcceptedQuotation(qs)));
        } catch (e) {
          if (e.status === 429) break;
          console.warn(`[datasheets] offerte van ${id}:`, e.message);
          // deal bestaat niet (bv. regieproject): morgen opnieuw, intussen de rest niet ophouden. Eerder bewaard materiaal blijft.
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query('INSERT INTO deal_materials (deal_id, work) VALUES ($1, NULL) ON CONFLICT (deal_id) DO UPDATE SET fetched_at = now()', [id]);
        }
        done += 1;
      }
      return { done, left: Math.max(0, todo.length - done) };
    } finally { this._filling = false; }
  }

  async _save(dealId, work) {
    await this.pool.query('INSERT INTO deal_materials (deal_id, work) VALUES ($1, $2) ON CONFLICT (deal_id) DO UPDATE SET work = EXCLUDED.work, fetched_at = now()', [dealId, work ? JSON.stringify(work) : null]);
  }

  /* ---------- wat hoort waar ---------- */
  async _plan() {
    const files = await this.files();
    const rows = (await this.pool.query(`SELECT p.project_id, COALESCE(p.project_title, d.title) AS title, d.customer, m.work, (m.deal_id IS NOT NULL) AS known, (f.project_id IS NOT NULL) AS folder
        FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN deal_materials m ON m.deal_id = p.deal_id LEFT JOIN document_folders f ON f.project_id = p.project_id
       WHERE NOT p.closed ORDER BY d.customer, p.project_id`)).rows;
    const done = new Set((await this.pool.query('SELECT project_id, file_id FROM project_datasheets')).rows.map((r) => `${r.project_id}|${r.file_id}`));
    const missing = new Map(); // offertelijn zonder datasheet -> projecten
    const projects = rows.map((r) => {
      const items = M.itemsOf(r.work); const found = new Map(); const covered = new Set();
      for (const f of files) { const l = M.matchItems(f.re, items); if (l.length) found.set(f.id, l[0].name); l.forEach((i) => covered.add(i)); }
      for (const it of items) {
        if (!covered.has(it)) { if (!missing.has(it.name)) missing.set(it.name, new Set()); missing.get(it.name).add(r.project_id); }
      }
      return { projectId: r.project_id, title: r.title, customer: r.customer, known: r.known, folder: r.folder, items: items.length,
        files: [...found].map(([id, line]) => ({ id, name: files.find((f) => f.id === id).name, line, done: done.has(`${r.project_id}|${id}`) })) };
    });
    return { files, projects, missing };
  }

  async overview() {
    const [{ files, projects, missing }, settings] = await Promise.all([this._plan(), this.getSettings()]);
    const count = new Map(); projects.forEach((p) => p.files.forEach((f) => count.set(f.id, (count.get(f.id) || 0) + 1)));
    return {
      auto: settings.auto,
      files: files.map(({ re, ...f }) => ({ ...f, projects: count.get(f.id) || 0 })),
      projects: projects.filter((p) => p.files.length).map(({ known, items, ...p }) => p),
      total: projects.length, unread: projects.filter((p) => !p.known).length, noMaterial: projects.filter((p) => p.known && !p.items).length,
      toCopy: projects.reduce((n, p) => n + p.files.filter((f) => !f.done).length, 0),
      missing: [...missing].map(([name, s]) => ({ name, projects: s.size })).sort((a, b) => b.projects - a.projects || a.name.localeCompare(b.name, 'nl')).slice(0, 60),
    };
  }

  /* ---------- kopiëren ---------- */
  async run({ budgetMs = 40000, max = 200, projectId = null } = {}) {
    if (this._busy) throw graphError(409, 'Er loopt al een ronde. Probeer het over een minuut opnieuw.');
    this._busy = true; const until = Date.now() + budgetMs; const out = { copied: 0, present: 0, errors: [] };
    try {
      const { projects } = await this._plan(); const { driveId } = await this.documents.drive();
      const todo = projects.map((p) => ({ ...p, files: p.files.filter((f) => !f.done) })).filter((p) => p.files.length && (!projectId || p.projectId === projectId));
      for (const p of todo) {
        if (Date.now() > until || out.copied + out.present >= max) break;
        try {
          // eslint-disable-next-line no-await-in-loop
          const target = await this.documents.sharedFolder(p.projectId, 'asbuilt');
          // eslint-disable-next-line no-await-in-loop
          const have = new Set((await this.documents._children(driveId, target.id)).map((i) => i.name.toLowerCase()));
          const sent = [];
          for (const f of p.files) {
            if (have.has(f.name.toLowerCase())) { await this._record(p.projectId, f, target.id); out.present += 1; continue; } // eslint-disable-line no-await-in-loop, no-continue
            // eslint-disable-next-line no-await-in-loop
            await this.documents.graph.request('POST', `/drives/${driveId}/items/${f.id}/copy?@microsoft.graph.conflictBehavior=fail`, { parentReference: { driveId, id: target.id }, name: f.name });
            sent.push(f);
          }
          // Microsoft kopieert op de achtergrond: pas noteren als het bestand er echt staat (anders volgende ronde opnieuw bekijken)
          let open = sent;
          for (let i = 0; i < 8 && open.length; i += 1) {
            await sleep(this.wait); // eslint-disable-line no-await-in-loop
            const now = new Set((await this.documents._children(driveId, target.id)).map((x) => x.name.toLowerCase())); // eslint-disable-line no-await-in-loop
            for (const f of open.filter((x) => now.has(x.name.toLowerCase()))) { await this._record(p.projectId, f, target.id); out.copied += 1; } // eslint-disable-line no-await-in-loop
            open = open.filter((x) => !now.has(x.name.toLowerCase()));
          }
          if (open.length) out.errors.push(`${p.customer}: ${open.map((f) => f.name).join(', ')} nog niet zichtbaar`);
        } catch (e) {
          out.errors.push(`${p.customer}: ${e.message}`); console.warn(`[datasheets] ${p.projectId}:`, e.message);
          if ([401, 403, 429, 503].includes(e.status)) break;
        }
      }
    } finally { this._busy = false; }
    if (out.copied) console.log(`[datasheets] ${out.copied} bestanden in klantdossiers gezet`);
    return out;
  }

  async _record(projectId, f, folderId) {
    await this.pool.query('INSERT INTO project_datasheets (project_id, file_id, name, folder_id) VALUES ($1,$2,$3,$4) ON CONFLICT (project_id, file_id) DO NOTHING', [projectId, f.id, f.name, folderId]);
  }

  /* ---------- datasheets zelf ophalen bij de fabrikant ---------- */
  async _get(url, type, max) {
    const res = await this.fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error(`site gaf fout ${res.status}`);
    if (Number(res.headers.get('content-length')) > max) throw new Error('bestand te groot');
    const buf = Buffer.from(await res.arrayBuffer()); if (buf.length > max) throw new Error('bestand te groot');
    return type === 'text' ? buf.toString('utf8') : buf;
  }

  /** Vaste links + productfiches die op de sites van de fabrikanten staan (die lijst wordt 30 dagen onthouden). */
  async sources() {
    const row = (await this.pool.query('SELECT value FROM settings WHERE key = $1', [INDEX_KEY])).rows[0]; let index = row && row.value;
    if (!index || Date.now() - new Date(index.at).getTime() > 30 * 864e5) {
      const files = []; let pages = 0;
      for (const site of this.sites) { const r = await S.crawl(site, (u) => this._get(u, 'text', 8 * 1024 * 1024)); files.push(...r.files); pages += r.pages - r.failed; } // eslint-disable-line no-await-in-loop
      console.log(`[datasheets] ${files.length} productfiches gevonden op ${pages} pagina's`);
      index = { at: new Date(files.length ? Date.now() : Date.now() - 29 * 864e5).toISOString(), files: files.length ? files : (index && index.files) || [] }; // niets gevonden: morgen opnieuw
      await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [INDEX_KEY, JSON.stringify(index)]);
    }
    return S.unique([...this.catalog, ...index.files]);
  }

  /** Enkel ophalen wat een lopend project nodig heeft en nog niet in Handleidingen staat. */
  async fetchMissing({ budgetMs = 40000 } = {}) {
    if (this._busy) throw graphError(409, 'Er loopt al een ronde. Probeer het over een minuut opnieuw.');
    this._busy = true; const until = Date.now() + budgetMs; const out = { added: [], errors: [], left: 0 };
    try {
      const all = await this.sources();
      const offers = (await this.pool.query('SELECT DISTINCT m.deal_id, m.work FROM deal_materials m JOIN projects p ON p.deal_id = m.deal_id WHERE NOT p.closed AND m.work IS NOT NULL')).rows.map((r) => M.itemsOf(r.work));
      // al opgehaald (ook als het nadien bewust verwijderd werd): niet opnieuw; een mislukte poging na een dag wel
      const known = new Set((await this.pool.query("SELECT url FROM datasheet_sources WHERE file_id IS NOT NULL OR tried_at > now() - interval '1 day'")).rows.map((r) => r.url));
      const { driveId, rootId, items } = await this._items(); const have = new Map(items.map((i) => [i.name.toLowerCase(), i.id]));
      const todo = all.filter((f) => !known.has(f.url)).filter((f) => { const re = M.compile(f.terms); return offers.some((items) => M.matchItems(re, items).length); });
      out.left = todo.length;
      for (const f of todo) {
        if (Date.now() > until) break;
        try {
          let id = have.get(f.name.toLowerCase());
          if (!id) {
            const buf = await this._get(f.url, 'pdf', MAX_PDF); // eslint-disable-line no-await-in-loop
            if (!buf.subarray(0, 1024).includes('%PDF-')) throw new Error('de link geeft geen pdf meer');
            const brand = brandOf(f.name); const dir = brand ? (await this._brandDir(driveId, rootId, brand)).id : rootId; // eslint-disable-line no-await-in-loop
            id = (await this.manuals.upload(dir, f.name, buf, null)).id; // eslint-disable-line no-await-in-loop
            if (!id) throw new Error('bewaren in SharePoint mislukt');
            await this.setTerms(id, f.terms, 'cockpit'); out.added.push(f.name); // eslint-disable-line no-await-in-loop
          }
          await this._source(f, id, null); // eslint-disable-line no-await-in-loop
        } catch (e) {
          out.errors.push(`${f.name}: ${e.message}`); console.warn(`[datasheets] ${f.name}:`, e.message);
          await this._source(f, null, e.message); // eslint-disable-line no-await-in-loop
          if ([401, 403, 503].includes(e.status)) break;
        }
        out.left -= 1;
      }
    } finally { this._busy = false; }
    return out;
  }

  async _source(f, fileId, error) {
    await this.pool.query('INSERT INTO datasheet_sources (url, name, file_id, error) VALUES ($1,$2,$3,$4) ON CONFLICT (url) DO UPDATE SET file_id = EXCLUDED.file_id, error = EXCLUDED.error, tried_at = now()', [f.url, f.name, fileId, error ? String(error).slice(0, 300) : null]);
  }

  async tick() {
    if (!this.documents.configured || !(await this.getSettings()).auto) return null;
    await this.fill(15);
    await this.fetchMissing({ budgetMs: 25000 }).catch((e) => console.warn('[datasheets] ophalen bij de fabrikant:', e.message));
    return this.run({ budgetMs: 25000, max: 40 });
  }
}

module.exports = { DatasheetService, brandOf };
