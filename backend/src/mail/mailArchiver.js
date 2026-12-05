/**
 * Eenmalig (en later opnieuw te gebruiken) archiveren van klantmappen in de gedeelde mailbox:
 *
 *   Lopende projecten/<klant>  ──►  Projectarchief A-M/<klant>   (of N-Z, volgens de 1e letter van de mapnaam)
 *
 * Enkel klanten waarvan ALLE projecten in de cockpit afgewerkt zijn. Staat de klant al in het archief
 * (vorig project), dan komt de map eronder als submap "<projecttitel> <jaar>".
 *
 * Werkwijze in twee stappen (niets gebeurt zonder bevestiging):
 *   1. plan()     -> lijst: verplaatsen / twijfel / nog lopend / geen klant gevonden (bewaard in settings)
 *   2. execute()  -> voert ENKEL de regels "verplaatsen" van dat bewaarde plan uit, op de achtergrond.
 * Twijfel wordt nooit uitgevoerd.
 */
const { normName, sortedKey } = require('./folderMover');

const PLAN_KEY = 'mail_archive_plan';
const ARCHIVES = [{ name: 'Projectarchief A-M', test: (c) => c >= 'a' && c <= 'm' }, { name: 'Projectarchief N-Z', test: (c) => c >= 'n' && c <= 'z' }];

function archiveFor(folderName) {
  const c = normName(folderName).charAt(0);
  return (ARCHIVES.find((a) => a.test(c)) || ARCHIVES[0]).name; // cijfers e.d. -> A-M
}

/** Naam voor de submap van een project: "<titel> <jaar>", zonder tekens die Outlook niet wil. */
function projectFolderName(title, year) {
  const t = String(title || 'Project').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
  return year ? `${t} ${year}` : t;
}

/**
 * Plan maken (pure functie): folders = mappen direct onder Lopende projecten,
 * projects = [{ customer, project_title, deal_title, closed, deal_closed_at }],
 * archived = { 'Projectarchief A-M': [{ name }], ... } (klantmappen die al in het archief staan).
 */
function buildPlan({ folders, projects, archived }) {
  // klanten groeperen op naam (zelfde normalisatie als bij het zoeken van mappen)
  const groups = new Map();
  for (const p of projects) {
    const key = normName(p.customer);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { customer: p.customer, sorted: sortedKey(p.customer), projects: [] });
    groups.get(key).projects.push(p);
  }
  const items = [];
  const used = new Map(); // folderId -> klantgroep
  for (const f of folders) {
    const norm = normName(f.displayName);
    const sorted = sortedKey(f.displayName);
    const hits = [...groups.values()].filter((g) => normName(g.customer) === norm || (sorted.includes(' ') && g.sorted === sorted));
    if (!hits.length) { items.push({ folderId: f.id, folder: f.displayName, action: 'nocustomer', reason: 'geen klant met die naam in de cockpit' }); continue; }
    if (hits.length > 1) { items.push({ folderId: f.id, folder: f.displayName, action: 'review', reason: `meerdere klanten passen: ${hits.map((h) => h.customer).join(', ')}` }); continue; }
    const g = hits[0];
    if (used.has(g)) {
      items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'review', reason: `klant heeft meerdere mappen in Lopende projecten (ook "${used.get(g)}")` });
      continue;
    }
    used.set(g, f.displayName);
    const open = g.projects.filter((p) => !p.closed);
    if (open.length) { items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'running', reason: `${open.length} project(en) nog lopend` }); continue; }
    const archive = archiveFor(f.displayName);
    const existing = (archived[archive] || []).find((a) => normName(a.name) === norm);
    if (!existing) {
      items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'move', archive, target: `${archive}/${f.displayName}` });
      continue;
    }
    // klant staat al in het archief -> submap "<projecttitel> <jaar>"
    const closed = g.projects.filter((p) => p.closed);
    if (closed.length !== 1) {
      items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'review', archive, reason: `klant staat al in ${archive} en heeft ${closed.length} afgewerkte projecten: welke submapnaam?` });
      continue;
    }
    const p = closed[0];
    const year = p.deal_closed_at ? String(p.deal_closed_at instanceof Date ? p.deal_closed_at.toISOString() : p.deal_closed_at).slice(0, 4) : null;
    const sub = projectFolderName(p.project_title || p.deal_title, year);
    if ((existing.children || []).some((c) => normName(c) === normName(sub))) {
      items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'review', archive, reason: `submap "${sub}" bestaat al in ${archive}/${existing.name}` });
      continue;
    }
    items.push({ folderId: f.id, folder: f.displayName, customer: g.customer, action: 'move', archive, existingId: existing.id, rename: sub, target: `${archive}/${existing.name}/${sub}` });
  }
  return items;
}

class MailArchiver {
  constructor({ mover, pool }) {
    this.mover = mover; // FolderMover: zelfde mailbox en Graph-hulpfuncties
    this.pool = pool;
    this._running = false;
  }

  async _getPlan() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [PLAN_KEY]).catch(() => ({ rows: [] }));
    return (r.rows[0] && r.rows[0].value) || null;
  }

  async _savePlan(plan) {
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [PLAN_KEY, JSON.stringify(plan)]);
  }

  async getPlan() { return { running: this._running, plan: await this._getPlan() }; }

  /** Archiefmap op het hoogste niveau; bestaat ze niet, dan (enkel bij create) aanmaken. */
  async _archiveRoot(name, create) {
    const list = await this.mover._children('msgfolderroot');
    const hit = list.find((f) => normName(f.displayName) === normName(name));
    if (hit || !create) return hit || null;
    return this.mover.graph.request('POST', this.mover._u('/mailFolders'), { displayName: name });
  }

  async plan(author = null) {
    if (!this.mover.configured) throw Object.assign(new Error('Mailmappen zijn niet ingesteld.'), { status: 503 });
    const lopend = await this.mover._topFolder(this.mover.targetName);
    const folders = await this.mover._children(lopend.id);
    const archived = {};
    for (const a of ARCHIVES) {
      // eslint-disable-next-line no-await-in-loop
      const root = await this._archiveRoot(a.name, false);
      if (!root) { archived[a.name] = []; continue; }
      // eslint-disable-next-line no-await-in-loop
      const kids = await this.mover._children(root.id);
      const list = [];
      for (const k of kids) {
        // submappen enkel nodig om dubbele projectnamen te vermijden
        // eslint-disable-next-line no-await-in-loop
        const sub = k.childFolderCount ? (await this.mover._children(k.id)).map((s) => s.displayName) : [];
        list.push({ id: k.id, name: k.displayName, children: sub });
      }
      archived[a.name] = list;
    }
    const projects = (await this.pool.query(
      `SELECT d.customer, d.title AS deal_title, d.deal_closed_at, p.project_title, COALESCE(p.closed, FALSE) AS closed
       FROM projects p JOIN deals d ON d.deal_id = p.deal_id`)).rows;
    const items = buildPlan({ folders, projects, archived });
    const plan = { createdAt: new Date().toISOString(), createdBy: author, mailbox: this.mover.mailbox, items, executedAt: null };
    await this._savePlan(plan);
    return { running: false, plan };
  }

  /** Voert de regels "move" van het bewaarde plan uit (achtergrond). Twijfel/lopend/geen klant: nooit. */
  async execute(author = null) {
    if (this._running) throw Object.assign(new Error('Het archiveren loopt al.'), { status: 409 });
    const plan = await this._getPlan();
    if (!plan || !plan.items) throw Object.assign(new Error('Maak eerst een plan.'), { status: 400 });
    if (Date.now() - new Date(plan.createdAt).getTime() > 24 * 3600 * 1000) throw Object.assign(new Error('Het plan is ouder dan een dag: maak eerst een nieuw plan.'), { status: 409 });
    const todo = plan.items.filter((i) => i.action === 'move' && !i.done);
    if (!todo.length) throw Object.assign(new Error('Er staat niets te verplaatsen in het plan.'), { status: 400 });
    this._running = true;
    plan.executedAt = new Date().toISOString(); plan.executedBy = author;
    await this._savePlan(plan);
    (async () => {
      const roots = {};
      const lopend = await this.mover._topFolder(this.mover.targetName);
      const stillThere = new Set((await this.mover._children(lopend.id)).map((f) => f.id));
      for (const it of todo) {
        try {
          if (!stillThere.has(it.folderId)) throw new Error('map staat niet meer in Lopende projecten');
          // eslint-disable-next-line no-await-in-loop
          if (!roots[it.archive]) roots[it.archive] = await this._archiveRoot(it.archive, true);
          if (it.existingId) {
            // eslint-disable-next-line no-await-in-loop
            await this.mover.graph.request('PATCH', this.mover._u(`/mailFolders/${encodeURIComponent(it.folderId)}`), { displayName: it.rename });
            // eslint-disable-next-line no-await-in-loop
            await this.mover.graph.request('POST', this.mover._u(`/mailFolders/${encodeURIComponent(it.folderId)}/move`), { destinationId: it.existingId });
          } else {
            // eslint-disable-next-line no-await-in-loop
            await this.mover.graph.request('POST', this.mover._u(`/mailFolders/${encodeURIComponent(it.folderId)}/move`), { destinationId: roots[it.archive].id });
          }
          it.done = new Date().toISOString();
          console.log(`[archief] ${this.mover.targetName}/${it.folder} → ${it.target}`);
        } catch (err) {
          it.error = err.message;
          console.warn(`[archief] ${it.folder}: ${err.message}`);
        }
        // eslint-disable-next-line no-await-in-loop
        await this._savePlan(plan);
      }
      plan.finishedAt = new Date().toISOString();
      await this._savePlan(plan);
    })().catch((e) => console.error('[archief] mislukt:', e.message)).finally(() => { this._running = false; });
    return { started: true, count: todo.length };
  }
}

module.exports = { MailArchiver, buildPlan, archiveFor, projectFolderName };
