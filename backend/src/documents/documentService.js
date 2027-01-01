const { graphError } = require('../m365/graphClient');

/**
 * Documentenbeheer in SharePoint (Microsoft 365) via Microsoft Graph.
 *
 * Structuur in de documentbibliotheek van de site (SHAREPOINT_SITE_URL):
 *   <hoofdmap, standaard "Klanten"> / <klant> / <overkoepelende mappen: offerte, algemene plannen, foto's, as-built>
 *                                             / <besteldatum + projecttitel> / <technisch, keuring>
 *   (indeling: dossierLayout.js)
 *
 * Veiligheid:
 *  - De app heeft (via Sites.Selected) enkel toegang tot die ene site.
 *  - Elke bewerking op een bestand/map wordt gecontroleerd: het moet BINNEN de hoofdmap liggen.
 *  - Gewone gebruikers (rol 'user') zien de afgeschermde mappen niet (instelbaar).
 */
const DEFAULTS = {
  root: 'Klanten',
  shared: ['01 Offerte & bestelling', '02 Algemene plannen', "03 Foto's", '04 As-built documentatie & handleidingen'],
  subfolders: ['Technisch & plannen', 'Keuring & AREI'],
  restricted: ['05 Facturen'],
};
const SETTINGS_KEY = 'documents';
const SELECT = 'id,name,size,folder,file,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference';
const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;
const CHUNK = 5 * 1024 * 1024 + 2 * 327680; // veelvoud van 320 KiB, zoals Graph vraagt

/** Naam die SharePoint aanvaardt: geen " * : < > ? / \ | , geen punt/spatie op het einde. */
function safeName(name, fallback = 'Zonder naam') {
  const s = String(name || '').replace(/["*:<>?/\\|\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim()
    .replace(/[. ]+$/, '').slice(0, 120);
  return s || fallback;
}

function parseSiteUrl(url) {
  const m = /^https:\/\/([a-z0-9-]+\.sharepoint\.com)(\/sites\/[^/?#]+|\/teams\/[^/?#]+)?\/?$/i.exec(String(url || '').trim());
  if (!m) return null;
  return { hostname: m[1].toLowerCase(), path: m[2] || '' };
}

const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const canSeeRestricted = (user) => !user || user.role === 'admin' || user.role === 'supervisor';

class DocumentService {
  /**
   * settingsKey/defaults: een tweede instantie (Handleidingen) gebruikt een eigen hoofdmap.
   * minEditDepth: vanaf welke diepte (0 = hoofdmap) hernoemen/verwijderen mag.
   */
  constructor({ graph, pool, siteUrl, settingsKey = SETTINGS_KEY, defaults = DEFAULTS, minEditDepth = 3, label = 'documentenmap' }) {
    this.settingsKey = settingsKey;
    this.defaults = defaults;
    this.minEditDepth = minEditDepth;
    this.label = label;
    this.graph = graph;
    this.pool = pool;
    this.site = parseSiteUrl(siteUrl);
    this.siteUrl = siteUrl || '';
    this._drive = null;
  }

  get configured() { return !!(this.graph && this.graph.configured && this.site); }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [this.settingsKey]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    const D = this.defaults;
    return {
      root: v.root || D.root,
      shared: Array.isArray(v.shared) ? v.shared : D.shared || [],
      // zonder "shared" zijn het nog instellingen van de oude indeling (01-06 per project)
      subfolders: Array.isArray(v.subfolders) && (Array.isArray(v.shared) || !D.shared) ? v.subfolders : D.subfolders,
      restricted: Array.isArray(v.restricted) ? v.restricted : D.restricted,
    };
  }

  async saveSettings({ shared, subfolders, restricted }) {
    const clean = (arr) => (Array.isArray(arr) ? arr : String(arr || '').split('\n'))
      .map((x) => safeName(x, '')).filter(Boolean).slice(0, 30);
    const cur = await this.getSettings();
    const next = { root: cur.root, shared: shared === undefined ? cur.shared : clean(shared), subfolders: clean(subfolders), restricted: clean(restricted) };
    await this.pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [this.settingsKey, JSON.stringify(next)]);
    return next;
  }

  /** Site + documentbibliotheek (eenmalig opgezocht). */
  async drive() {
    if (this._drive) return this._drive;
    if (!this.configured) throw graphError(503, this.site ? 'De koppeling met Microsoft 365 is nog niet ingesteld.' : 'SHAREPOINT_SITE_URL ontbreekt of is ongeldig.');
    const site = await this.graph.request('GET', `/sites/${this.site.hostname}:${this.site.path || '/'}`);
    const drive = await this.graph.request('GET', `/sites/${site.id}/drive?$select=id,name,webUrl`);
    this._drive = { siteId: site.id, driveId: drive.id, siteName: site.displayName || site.name, webUrl: drive.webUrl };
    return this._drive;
  }

  _rootPath(driveId, root) { return `/drives/${driveId}/root:/${root}`; }

  /** Volledig pad van een item ("/drives/x/root:/Klanten/A/B") of null. */
  static itemPath(item) {
    const p = item && item.parentReference && item.parentReference.path;
    if (!p) return null; // de bibliotheek-root zelf
    return `${decodeURIComponent(p)}/${item.name}`;
  }

  /** Relatief pad t.o.v. de hoofdmap, als lijst segmenten; null = buiten de hoofdmap. */
  async _relative(item) {
    const { driveId } = await this.drive();
    const { root } = await this.getSettings();
    const base = this._rootPath(driveId, root);
    const full = DocumentService.itemPath(item);
    if (!full) return null;
    if (full === base) return [];
    if (!full.startsWith(`${base}/`)) return null;
    return full.slice(base.length + 1).split('/');
  }

  /** Item ophalen en controleren: binnen de hoofdmap en zichtbaar voor deze gebruiker. */
  async _checkedItem(itemId, user) {
    if (!/^[A-Za-z0-9!_-]{5,100}$/.test(String(itemId || ''))) throw graphError(400, 'Ongeldig item.');
    const { driveId } = await this.drive();
    const item = await this.graph.request('GET', `/drives/${driveId}/items/${itemId}?$select=${SELECT}`);
    const rel = await this._relative(item);
    if (!rel) throw graphError(403, `Dit item ligt buiten de ${this.label} van de cockpit.`);
    if (!canSeeRestricted(user)) {
      const { restricted } = await this.getSettings();
      const blocked = restricted.map((r) => r.toLowerCase());
      if (rel.some((seg) => blocked.includes(seg.toLowerCase()))) throw graphError(403, 'Geen toegang tot deze map.');
    }
    return { item, rel, driveId };
  }

  /** Map met deze naam onder parentId (bestaande hergebruiken). */
  async _ensureChild(driveId, parentId, name) {
    try {
      return await this.graph.request('POST', `/drives/${driveId}/items/${parentId}/children`,
        { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
    } catch (e) {
      if (e.status !== 409) throw e;
      return this.graph.request('GET', `/drives/${driveId}/items/${parentId}:/${encodeURIComponent(name)}?$select=${SELECT}`);
    }
  }

  async _rootFolder() {
    const { driveId } = await this.drive();
    const { root } = await this.getSettings();
    const libRoot = await this.graph.request('GET', `/drives/${driveId}/root?$select=id`);
    return this._ensureChild(driveId, libRoot.id, root);
  }

  static projectFolderName(row) {
    const date = row.deal_closed_at ? String(row.deal_closed_at instanceof Date ? row.deal_closed_at.toISOString() : row.deal_closed_at).slice(0, 10) : '';
    return safeName(`${date} ${row.project_title || row.deal_title || 'Project'}`.trim());
  }

  /** Projectmap (en klantmap + vaste submappen) aanmaken of terugvinden. Bewaard in document_folders. */
  async ensureProjectFolder(projectId) {
    const known = (await this.pool.query('SELECT * FROM document_folders WHERE project_id = $1', [projectId])).rows[0];
    const { driveId } = await this.drive();
    if (known) {
      try {
        return await this.graph.request('GET', `/drives/${driveId}/items/${known.folder_id}?$select=${SELECT}`);
      } catch (e) {
        if (e.status !== 404) throw e; // map verwijderd in SharePoint -> opnieuw aanmaken
      }
    }
    const row = (await this.pool.query(
      `SELECT p.project_id, p.project_title, d.title AS deal_title, d.customer, d.deal_closed_at
         FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`, [projectId])).rows[0];
    if (!row) throw graphError(404, 'Project niet gevonden.');
    const settings = await this.getSettings();
    const rootFolder = await this._rootFolder();
    // staat de klant van de NAS er al onder een nettere naam ("DE SMET JAN" -> "Jan De Smet"), dan die map gebruiken
    const alias = (await this.pool.query('SELECT target_customer FROM nas_folders WHERE lower(name_tl) = lower($1) AND NOT EXISTS (SELECT 1 FROM nas_folders x WHERE lower(x.target_customer) = lower($1)) LIMIT 1', [row.customer])).rows[0];
    const customer = await this._ensureChild(driveId, rootFolder.id, safeName((alias && alias.target_customer) || row.customer, 'Onbekende klant'));
    const folder = await this._ensureChild(driveId, customer.id, DocumentService.projectFolderName(row));
    for (const [parent, sub] of [...settings.shared.map((n) => [customer.id, n]), ...settings.subfolders.map((n) => [folder.id, n])]) {
      // eslint-disable-next-line no-await-in-loop
      await this._ensureChild(driveId, parent, sub);
    }
    await this.pool.query(
      `INSERT INTO document_folders (project_id, folder_id, web_url) VALUES ($1,$2,$3)
       ON CONFLICT (project_id) DO UPDATE SET folder_id = EXCLUDED.folder_id, web_url = EXCLUDED.web_url, created_at = now()`,
      [projectId, folder.id, folder.webUrl || null]);
    return this.graph.request('GET', `/drives/${driveId}/items/${folder.id}?$select=${SELECT}`);
  }

  /** Overkoepelende map van de klant voor dit project (kind: offerte, plannen, foto, asbuilt); bij verschillende werken de submap van dit werk. */
  async sharedFolder(projectId, kind) {
    const L = require('./dossierLayout'); const { driveId } = await this.drive(); const name = L.names(await this.getSettings())[kind];
    const project = await this.ensureProjectFolder(projectId); const top = await this._ensureChild(driveId, project.parentReference.id, name);
    const sub = await L.bucketForProject(this.pool, projectId).catch(() => null);
    return sub ? this._ensureChild(driveId, top.id, safeName(sub)) : top;
  }

  /** Klantmap: alle projectmappen van deze klant aanmaken/terugvinden en de klantmap teruggeven. */
  async ensureCustomerFolder(projectIds, user) {
    const ids = [...new Set((projectIds || []).map(String))].filter((id) => /^[A-Za-z0-9-]{1,64}$/.test(id)).slice(0, 30);
    if (!ids.length) throw graphError(400, 'Geen projecten voor deze klant.');
    let parentId = null;
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      const f = await this.ensureProjectFolder(id);
      parentId = parentId || (f.parentReference && f.parentReference.id) || null;
    }
    if (!parentId) throw graphError(502, 'Klantmap niet gevonden.');
    return this.list(parentId, user);
  }

  /** Lopende projecten zonder map: in kleine porties aanmaken (tijdens de sync). */
  async ensureFoldersBatch(max = 10) {
    if (!this.configured || this._batchRunning) return { skipped: true };
    this._batchRunning = true;
    let done = 0;
    try {
      const todo = (await this.pool.query(`
        SELECT p.project_id FROM projects p LEFT JOIN document_folders f ON f.project_id = p.project_id
         WHERE NOT p.closed AND f.project_id IS NULL ORDER BY p.project_id LIMIT $1`, [max])).rows;
      for (const r of todo) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.ensureProjectFolder(r.project_id); done += 1;
        } catch (e) {
          this.lastError = e.message;
          console.warn(`[documenten] map ${r.project_id}: ${e.message}`);
          if (e.status === 401 || e.status === 403 || e.status === 503) break; // koppeling stuk: niet blijven proberen
        }
      }
      return { done, requested: todo.length };
    } finally { this._batchRunning = false; }
  }

  static view(item) {
    return {
      id: item.id, name: item.name, isFolder: !!item.folder, childCount: item.folder ? item.folder.childCount : null,
      size: item.size || 0, mimeType: item.file ? item.file.mimeType : null, webUrl: item.webUrl || null,
      modifiedAt: item.lastModifiedDateTime || null,
      modifiedBy: item.lastModifiedBy && item.lastModifiedBy.user ? item.lastModifiedBy.user.displayName || null : null,
    };
  }

  /** Inhoud van een map (gefilterd voor gewone gebruikers) + kruimelpad. */
  async list(itemId, user) {
    const { item, rel, driveId } = await this._checkedItem(itemId, user);
    if (!item.folder) throw graphError(400, 'Dit is geen map.');
    const children = [];
    let url = `/drives/${driveId}/items/${item.id}/children?$select=${SELECT}&$top=200`;
    for (let i = 0; i < 10 && url; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const page = await this.graph.request('GET', url);
      children.push(...(page.value || []));
      url = page['@odata.nextLink'] || null;
    }
    const { restricted } = await this.getSettings();
    const blocked = restricted.map((r) => r.toLowerCase());
    const visible = canSeeRestricted(user) ? children : children.filter((c) => !blocked.includes(c.name.toLowerCase()));
    visible.sort((a, b) => (!!b.folder - !!a.folder) || a.name.localeCompare(b.name, 'nl', { numeric: true }));
    // in een projectmap: de overkoepelende mappen van de klant erbij (offerte, plannen, foto's, as-built)
    let shared = [];
    if (rel.length === 2 && item.parentReference && item.parentReference.id) {
      const { shared: want } = await this.getSettings();
      if (want.length && !want.includes(item.name)) {
        const sib = await this.graph.request('GET', `/drives/${driveId}/items/${item.parentReference.id}/children?$select=${SELECT}&$top=200`).catch(() => ({ value: [] }));
        shared = (sib.value || []).filter((x) => x.folder && want.includes(x.name) && (canSeeRestricted(user) || !blocked.includes(x.name.toLowerCase())))
          .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true })).map(DocumentService.view);
      }
    }
    return { folder: DocumentService.view(item), path: rel, items: visible.map(DocumentService.view), shared };
  }

  async rootListing(user) {
    const root = await this._rootFolder();
    return this.list(root.id, user);
  }

  /** Breadcrumb-ID's: map-items van de hoofdmap tot dit item. */
  async breadcrumb(itemId, user) {
    const { rel, driveId } = await this._checkedItem(itemId, user);
    const { root } = await this.getSettings();
    const crumbs = [];
    for (let i = 0; i <= rel.length; i += 1) {
      const p = [root, ...rel.slice(0, i)].map(encodeURIComponent).join('/');
      // eslint-disable-next-line no-await-in-loop
      const it = await this.graph.request('GET', `/drives/${driveId}/root:/${p}?$select=id,name`);
      crumbs.push({ id: it.id, name: i === 0 ? root : it.name });
    }
    return crumbs;
  }

  async createFolder(parentId, name, user) {
    this._walks = null;
    const { item, driveId } = await this._checkedItem(parentId, user);
    if (!item.folder) throw graphError(400, 'Kies een map.');
    const created = await this.graph.request('POST', `/drives/${driveId}/items/${item.id}/children`,
      { name: safeName(name), folder: {}, '@microsoft.graph.conflictBehavior': 'rename' });
    return DocumentService.view(created);
  }

  /** Upload (buffer). Klein: rechtstreeks; groot: uploadsessie in stukken. Bestaat de naam al -> hernoemd. */
  async upload(parentId, filename, buffer, user) {
    this._walks = null;
    const { item, driveId } = await this._checkedItem(parentId, user);
    if (!item.folder) throw graphError(400, 'Kies een map.');
    const name = safeName(filename, 'bestand');
    if (buffer.length <= SIMPLE_UPLOAD_MAX) {
      const r = await this.graph.request('PUT',
        `/drives/${driveId}/items/${item.id}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=rename`,
        buffer, { raw: true, headers: { 'Content-Type': 'application/octet-stream' } });
      return DocumentService.view(r);
    }
    const session = await this.graph.request('POST', `/drives/${driveId}/items/${item.id}:/${encodeURIComponent(name)}:/createUploadSession`,
      { item: { '@microsoft.graph.conflictBehavior': 'rename' } });
    let result = null;
    for (let start = 0; start < buffer.length; start += CHUNK) {
      const end = Math.min(start + CHUNK, buffer.length) - 1;
      // uploadUrl is vooraf geautoriseerd: zonder Bearer-token
      // eslint-disable-next-line no-await-in-loop
      const res = await this.graph.fetch(session.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${buffer.length}` },
        body: buffer.subarray(start, end + 1),
      });
      if (!res.ok && res.status !== 202) throw graphError(res.status, `Upload mislukt (${res.status}).`);
      // eslint-disable-next-line no-await-in-loop
      if (res.status === 200 || res.status === 201) result = await res.json();
    }
    return DocumentService.view(result || {});
  }

  async rename(itemId, name, user) {
    this._walks = null;
    const { item, rel, driveId } = await this._checkedItem(itemId, user);
    if (rel.length < this.minEditDepth) throw graphError(400, this.minEditDepth >= 3 ? 'De hoofdmap, klant- en projectmappen hernoem je best in SharePoint zelf.' : 'De hoofdmap kan niet hernoemd worden.');
    const r = await this.graph.request('PATCH', `/drives/${driveId}/items/${item.id}`, { name: safeName(name) });
    return DocumentService.view(r);
  }

  /** Naar de prullenbak van SharePoint (93 dagen terug te halen). */
  async remove(itemId, user) {
    this._walks = null;
    const { item, rel, driveId } = await this._checkedItem(itemId, user);
    if (rel.length < this.minEditDepth) throw graphError(400, this.minEditDepth >= 3 ? 'Klant- en projectmappen kunnen niet vanuit de cockpit verwijderd worden.' : 'De hoofdmap kan niet verwijderd worden.');
    await this.graph.request('DELETE', `/drives/${driveId}/items/${item.id}`);
    return { ok: true };
  }

  /** Tijdelijke downloadlink (vooraf geautoriseerd, enkele minuten geldig). */
  async downloadUrl(itemId, user) {
    const { item, driveId } = await this._checkedItem(itemId, user);
    if (item.folder) throw graphError(400, 'Een map kan je niet downloaden.');
    const r = await this.graph.request('GET', `/drives/${driveId}/items/${item.id}?$select=id,name,@microsoft.graph.downloadUrl`);
    return { url: await this.graph.downloadUrl(driveId, item.id, r), name: r.name };
  }

  /** Inhoud van een bestand uit het dossier (Buffer), bv. als bijlage bij een mail. */
  async readFile(itemId, user) {
    const { item, driveId } = await this._checkedItem(itemId, user);
    if (item.folder) throw graphError(400, 'Dit is een map, geen bestand.');
    return this.graph.readFile(driveId, item.id);
  }

  async _children(driveId, id) {
    const out = []; let url = `/drives/${driveId}/items/${id}/children?$select=${SELECT}&$top=200`;
    for (let i = 0; i < 10 && url; i += 1) {
      const page = await this.graph.request('GET', url); // eslint-disable-line no-await-in-loop
      out.push(...(page.value || [])); url = page['@odata.nextLink'] || null;
    }
    return out;
  }

  /** Hele boom (handleidingen: klein genoeg), 10 minuten onthouden. */
  async _whole(driveId) {
    if (this._tree && Date.now() - this._tree.at < 10 * 60 * 1000) return this._tree.items;
    const items = []; let level = [{ id: (await this._rootFolder()).id, path: [] }];
    for (let d = 0; d < 5 && level.length; d += 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 6) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(level.slice(i, i + 6).map(async (f) => { for (const it of await this._children(driveId, f.id)) { items.push({ ...DocumentService.view(it), path: f.path.join(' / ') }); if (it.folder && it.folder.childCount !== 0) next.push({ id: it.id, path: [...f.path, it.name] }); } }));
      }
      level = next;
    }
    this._tree = { at: Date.now(), items }; return items;
  }

  /**
   * Zoeken op naam. Microsoft Graph kan niet zoeken met toegang tot één site (Sites.Selected), dus doorlopen we zelf:
   * eerst de mappen onder de hoofdmap (klant), daarna alles daaronder. Woorden die niet in de klantnaam zitten, filteren de bestanden.
   * only: enkel bestanden waarvan het pad (submap en naam) hieraan voldoet.
   */
  async search(q, user, { only = null, depth = 3, maxTop = 4 } = {}) {
    const words = norm(String(q || '').slice(0, 100)).split(' ').filter((w) => w.length > 1);
    if (!words.length) return { items: [] };
    const { driveId } = await this.drive(); const { restricted } = await this.getSettings();
    const blocked = canSeeRestricted(user) ? [] : restricted.map((x) => x.toLowerCase());
    const allowed = (it) => !blocked.includes(it.name.toLowerCase());
    if (this.settingsKey !== SETTINGS_KEY) return { items: (await this._whole(driveId)).filter((x) => words.every((w) => norm(`${x.path} ${x.name}`).includes(w))).slice(0, 100) };
    if (!this._top || Date.now() - this._top.at > 5 * 60 * 1000) this._top = { at: Date.now(), items: await this._children(driveId, (await this._rootFolder()).id) };
    const hitsOf = (name) => { const n = ` ${norm(name)}`; return words.filter((w) => n.includes(` ${w}`)); };
    const scored = this._top.items.filter((x) => x.folder && allowed(x)).map((it) => ({ it, hits: hitsOf(it.name) })).filter((x) => x.hits.length);
    const best = Math.max(0, ...scored.map((x) => x.hits.join('').length));
    const tops = scored.filter((x) => x.hits.join('').length === best);
    const out = [];
    const walk = async (folder, path, level, rest) => {
      const kids = (await this._children(driveId, folder.id)).filter(allowed);
      for (const it of kids) if (!it.folder) { const full = norm(`${path.slice(1).join(' ')} ${it.name}`); if (rest.every((w) => full.includes(w)) && (!only || only.test(`${path.slice(1).join(' / ')} / ${it.name}`))) out.push({ ...DocumentService.view(it), path: path.join(' / ') }); }
      if (level < depth) await Promise.all(kids.filter((x) => x.folder && x.folder.childCount !== 0).map((x) => walk(x, [...path, x.name], level + 1, rest)));
    };
    for (const { it, hits } of tops.slice(0, maxTop)) await walk(it, [it.name], 1, words.filter((w) => !hits.includes(w))); // eslint-disable-line no-await-in-loop
    out.sort((x, y) => String(y.modifiedAt || '').localeCompare(String(x.modifiedAt || '')));
    return { items: [...(only ? [] : tops.slice(0, 20).map(({ it }) => ({ ...DocumentService.view(it), path: '' }))), ...out.slice(0, 100)], more: Math.max(0, tops.length - maxTop) };
  }

  /**
   * Zoeken op naam binnen één map en al haar submappen (mappen én bestanden). Alle woorden moeten in de naam of in het
   * pad vanaf deze map zitten; treffers op de naam zelf eerst. De boom wordt een minuut onthouden (zoeken tijdens het typen).
   * In de hoofdmap (alle klanten) is doorlopen te zwaar: daar geldt de gewone zoekfunctie op klantnaam.
   */
  async searchIn(itemId, q, user, { maxFolders = 400 } = {}) {
    const words = norm(String(q || '').slice(0, 100)).split(' ').filter(Boolean);
    const { item, rel, driveId } = await this._checkedItem(itemId, user);
    if (!item.folder) throw graphError(400, 'Dit is geen map.');
    if (norm(q).length < 2) return { items: [], total: 0 };
    if (!rel.length) { const r = await this.search(q, user); return { items: r.items, total: r.items.length, byCustomer: this.settingsKey === SETTINGS_KEY }; }
    if (!this._walks) this._walks = new Map();
    const walks = this._walks; // een schrijfactie intussen maakt this._walks leeg
    for (const [k, v] of walks) if (Date.now() - v.at > 60 * 1000) walks.delete(k);
    if (!walks.has(item.id)) {
      const tree = this._walk(driveId, item.id, maxFolders);
      walks.set(item.id, { at: Date.now(), tree });
      tree.catch(() => walks.delete(item.id));
    }
    const { items, truncated } = await walks.get(item.id).tree;
    const { restricted } = await this.getSettings();
    const blocked = canSeeRestricted(user) ? [] : restricted.map((x) => x.toLowerCase());
    const found = items.filter(({ it, path }) => ![...path, it.name].some((s) => blocked.includes(s.toLowerCase())))
      .map(({ it, path }) => { const name = norm(it.name); const full = `${norm(path.join(' '))} ${name}`; return { it, path, hit: words.every((w) => full.includes(w)), own: words.every((w) => name.includes(w)) }; })
      .filter((x) => x.hit)
      .sort((a, b) => (b.own - a.own) || (!!b.it.folder - !!a.it.folder) || a.it.name.localeCompare(b.it.name, 'nl', { numeric: true }));
    return { items: found.slice(0, 200).map(({ it, path }) => ({ ...DocumentService.view(it), path: path.join(' / ') })), total: found.length, truncated };
  }

  /** Alles onder een map, per niveau en met hoogstens 6 aanvragen tegelijk. */
  async _walk(driveId, rootId, maxFolders) {
    const items = []; let level = [{ id: rootId, path: [] }]; let n = 0; let truncated = false;
    while (level.length && !truncated) {
      const next = [];
      for (let i = 0; i < level.length; i += 6) {
        if (n >= maxFolders) { truncated = true; break; }
        const part = level.slice(i, i + 6); n += part.length;
        // eslint-disable-next-line no-await-in-loop
        const kids = await Promise.all(part.map((f) => this._children(driveId, f.id)));
        kids.forEach((list, k) => list.forEach((it) => {
          items.push({ it, path: part[k].path });
          if (it.folder && it.folder.childCount !== 0) next.push({ id: it.id, path: [...part[k].path, it.name] });
        }));
      }
      level = next;
    }
    return { items, truncated };
  }

  /** Verbindingstest voor de instellingen. */
  async check() {
    if (!this.configured) return { ok: false, configured: false, error: this.site ? 'Microsoft 365-koppeling ontbreekt.' : 'SHAREPOINT_SITE_URL ontbreekt of is ongeldig.' };
    try {
      this._drive = null;
      const d = await this.drive();
      const root = await this._rootFolder();
      return { ok: true, configured: true, siteName: d.siteName, libraryUrl: d.webUrl, rootUrl: root.webUrl };
    } catch (e) {
      return { ok: false, configured: true, error: e.message, status: e.status || null };
    }
  }
}

/** Handleidingen: Handleidingen / <categorie> / <merk> / <toestel> / bestanden. */
const MANUAL_DEFAULTS = { root: 'Handleidingen', subfolders: [], restricted: [] };

module.exports = { DocumentService, safeName, parseSiteUrl, DEFAULTS, MANUAL_DEFAULTS };
