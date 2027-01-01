/**
 * Datasheets automatisch in de klantdossiers.
 *
 * Bron: de bestanden die rechtstreeks in de map "Handleidingen" staan (geen submappen nodig). De cockpit herkent het toestel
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

const KEY = 'datasheets';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class DatasheetService {
  constructor({ pool, client, documents, manuals, wait = 1000 }) {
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
    const t = String(terms || '').replace(/\s*\n\s*/g, ', ').trim().slice(0, 500);
    if (t && !M.compile(t).length) throw graphError(400, 'Gebruik herkenningswoorden van minstens 3 tekens.');
    if (!t) await this.pool.query('DELETE FROM datasheet_terms WHERE file_id = $1', [fileId]);
    else await this.pool.query('INSERT INTO datasheet_terms (file_id, terms, updated_by) VALUES ($1,$2,$3) ON CONFLICT (file_id) DO UPDATE SET terms = EXCLUDED.terms, updated_by = EXCLUDED.updated_by, updated_at = now()', [fileId, t, author || null]);
    return { ok: true };
  }

  /** Bestanden in de hoofdmap Handleidingen, met hun herkenningswoorden. */
  async files() {
    const { driveId } = await this.manuals.drive();
    const root = await this.manuals._rootFolder();
    const items = (await this.manuals._children(driveId, root.id)).filter((i) => i.file);
    const own = new Map((await this.pool.query('SELECT file_id, terms FROM datasheet_terms')).rows.map((r) => [r.file_id, r.terms]));
    return items.map((i) => { const auto = M.defaultTerms(i.name); const terms = own.get(i.id) || auto; return { id: i.id, name: i.name, terms, own: own.has(i.id), auto, re: M.compile(terms) }; })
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
      const items = M.itemsOf(r.work); const found = new Map();
      for (const it of items) {
        const match = files.filter((f) => it.texts.some((t) => M.hits(f.re, t)));
        match.forEach((f) => { if (!found.has(f.id)) found.set(f.id, it.name); });
        if (!match.length) { if (!missing.has(it.name)) missing.set(it.name, new Set()); missing.get(it.name).add(r.project_id); }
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
  async run({ budgetMs = 40000, max = 200 } = {}) {
    if (this._busy) throw graphError(409, 'Er loopt al een ronde. Probeer het over een minuut opnieuw.');
    this._busy = true; const until = Date.now() + budgetMs; const out = { copied: 0, present: 0, errors: [] };
    try {
      const { projects } = await this._plan(); const { driveId } = await this.documents.drive();
      const todo = projects.map((p) => ({ ...p, files: p.files.filter((f) => !f.done) })).filter((p) => p.files.length);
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

  async tick() {
    if (!this.documents.configured || !(await this.getSettings()).auto) return null;
    await this.fill(15);
    return this.run({ budgetMs: 25000, max: 40 });
  }
}

module.exports = { DatasheetService };
