/**
 * Verhuis van de projectmappen op de NAS (Synology) naar de projectdossiers in SharePoint.
 *
 *  1. De mappenlijst van de NAS (W:\ = Projecten, Y:\ = Offertes; gemaakt met PowerShell) wordt in de
 *     cockpit ingelezen. De browser vat ze samen per klantmap; enkel die samenvatting komt hier binnen.
 *  2. Elke klantmap wordt gekoppeld aan een lopend project (klantnaam + categorie vs. projecttype).
 *     Zeker -> automatisch; twijfel -> kiezen in de cockpit; niets -> blijft op de NAS.
 *     "Afgewerkte projecten" gaat ongeordend naar een archiefmap. "Zonder gevolg" (offertes) blijft op de NAS.
 *  3. Het kopieerplan (JSON) gaat naar een PowerShell-script op de pc met de NAS-schijven. Dat script
 *     uploadt rechtstreeks naar SharePoint (Microsoft Graph, met de eigen aanmelding). De NAS blijft ongewijzigd.
 *  4. Daarna sorteert de cockpit "00 Van NAS" in de vaste submappen van het dossier.
 */
const { nameKeys } = require('../materials/deliveryMailParse');

const INBOX = '00 Van NAS';
const ARCHIVE_ROOT = 'Archief NAS';
/** Mappen bovenaan de NAS die een categorie zijn (daaronder: klantmappen). */
const CATEGORIES = ['pv', 'batterijen', 'laadpunten', 'warmtepompen', 'wp boilers', 'zonneboilers', 'totaalprojecten technieken', 'elektriciteit',
  'onderhoud', 'onderhoudscontracten', 'herstellingen', 'keuringen digitaal', 'ventilatie', 'sanitair', 'domotica', "camera's", 'stekkerpanelen'];
/** Bovenaan overslaan (geen klantmappen). */
const SKIP_TOP = ['afgewerkte projecten', 'zonder gevolg', 'network trash folder', 'trashbox', '#recycle', '@eadir', 'synologydrive', 'prijslijsten',
  'berekening prijzen', 'ai', 'bartec'];
/** Welk projecttype hoort bij een categorie (op de projecttitel). */
const CAT_TYPE = {
  pv: /zon|pv\b|panel|stekkerpaneel/i, batterijen: /batterij|thuisbatterij|alpha|\bess\b|opslag/i, laadpunten: /laad/i,
  warmtepompen: /warmtepomp|\bwp\b|ecodan|lucht|geothermie|monoblock/i, 'wp boilers': /boiler/i, zonneboilers: /zonneboiler/i,
  ventilatie: /ventilatie|\bd-?systeem/i, elektriciteit: /elektr|keuring|bord/i, stekkerpanelen: /stekker/i,
};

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
    const parts = m[1].split('\\').filter(Boolean);
    if (!parts.length) continue;
    const top = norm(parts[0]);
    if (SKIP_TOP.includes(top) || top.startsWith('.') || /_conflict_/.test(top)) continue;
    let key; let category; let name; let rest;
    if (CATEGORIES.includes(top)) {
      if (parts.length < 2) continue;
      [category, name] = [parts[0], parts[1]]; key = `${parts[0]}\\${parts[1]}`; rest = parts.slice(2);
    } else {
      [category, name] = [null, parts[0]]; key = parts[0]; rest = parts.slice(1);
    }
    const isFile = r.Length !== '' && r.Length != null && /\.[A-Za-z0-9]{1,6}$/.test(parts[parts.length - 1]);
    if (isFile && !rest.length) continue; // los bestand in een categoriemap (bv. een Excel-lijst)
    if (!map.has(key)) map.set(key, { source, path: key, category, name, files: 0, bytes: 0 });
    if (isFile) { const f = map.get(key); f.files += 1; f.bytes += Number(r.Length) || 0; }
  }
  return [...map.values()];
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
  return null; // blijft in 00 Van NAS
}

class NasMigrationService {
  constructor({ pool, documents }) { this.pool = pool; this.documents = documents; }

  async _projects() {
    // ook afgewerkte projecten: een klantmap kan nog bij een (al afgesloten) project horen
    const r = await this.pool.query(`SELECT p.project_id, p.project_title, d.title AS deal_title, d.customer, COALESCE(p.closed, FALSE) AS closed
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id`);
    return r.rows.map((x) => ({ projectId: x.project_id, customer: x.customer, title: x.project_title || x.deal_title, closed: x.closed }));
  }

  /** Samenvatting van de NAS-lijst inlezen en koppelen (bestaande keuzes blijven). */
  async importFolders(folders, { user = null } = {}) {
    if (!Array.isArray(folders) || folders.length > 5000) throw fail(400, 'Ongeldige mappenlijst.');
    const projects = await this._projects();
    let auto = 0; let doubt = 0; let none = 0;
    for (const f of folders) {
      const src = f.source === 'offertes' ? 'offertes' : 'projecten';
      const path = String(f.path || '').slice(0, 400);
      if (!path) continue;
      const folder = { name: String(f.name || path.split('\\').pop()).slice(0, 200), category: f.category ? String(f.category).slice(0, 100) : null };
      const m = matchFolder(folder, projects);
      if (m.auto) auto += 1; else if (m.candidates.length) doubt += 1; else none += 1;
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(`INSERT INTO nas_folders (source, path, category, name, files, bytes, candidates, auto_project_id, imported_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (source, path) DO UPDATE SET category = EXCLUDED.category, name = EXCLUDED.name, files = EXCLUDED.files, bytes = EXCLUDED.bytes,
          candidates = EXCLUDED.candidates, auto_project_id = EXCLUDED.auto_project_id, imported_at = now()`,
      [src, path, folder.category, folder.name, Number(f.files) || 0, Number(f.bytes) || 0, JSON.stringify(m.candidates), m.auto ? m.best.projectId : null, user]);
    }
    return { ok: true, auto, doubt, none };
  }

  async list() {
    const r = await this.pool.query(`SELECT f.*, d.customer AS chosen_customer, COALESCE(p.project_title, d.title) AS chosen_title
      FROM nas_folders f LEFT JOIN projects p ON p.project_id = COALESCE(f.chosen_project_id, f.auto_project_id) LEFT JOIN deals d ON d.deal_id = p.deal_id
      ORDER BY f.source, f.path`);
    return {
      items: r.rows.map((x) => ({
        id: x.id, source: x.source, path: x.path, category: x.category, name: x.name, files: x.files, bytes: Number(x.bytes) || 0,
        candidates: x.candidates, autoProjectId: x.auto_project_id, decision: x.decision, chosenProjectId: x.chosen_project_id,
        projectId: x.decision === 'skip' ? null : (x.chosen_project_id || x.auto_project_id),
        project: x.chosen_customer ? { customer: x.chosen_customer, title: x.chosen_title } : null,
        copiedAt: x.copied_at, sortedAt: x.sorted_at, sortResult: x.sort_result,
      })),
      projects: await this._projects(),
    };
  }

  async decide(id, { projectId = null, skip = false } = {}, user = null) {
    const row = (await this.pool.query('SELECT id FROM nas_folders WHERE id = $1', [Number(id)])).rows[0];
    if (!row) throw fail(404, 'Map niet gevonden.');
    if (skip) await this.pool.query(`UPDATE nas_folders SET decision = 'skip', chosen_project_id = NULL, decided_by = $2, decided_at = now() WHERE id = $1`, [row.id, user]);
    else {
      const p = (await this.pool.query('SELECT project_id FROM projects WHERE project_id = $1', [String(projectId || '')])).rows[0];
      if (!p) throw fail(404, 'Project niet gevonden.');
      await this.pool.query(`UPDATE nas_folders SET decision = 'chosen', chosen_project_id = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [row.id, p.project_id, user]);
    }
    return { ok: true };
  }

  /** Kopieerplan voor het PowerShell-script: per gekoppelde map de doelmap (item-id) in SharePoint. */
  async plan({ includeArchive = true } = {}) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    const { driveId } = await this.documents.drive();
    const rows = (await this.pool.query(`SELECT * FROM nas_folders WHERE decision IS DISTINCT FROM 'skip' AND COALESCE(chosen_project_id, auto_project_id) IS NOT NULL ORDER BY source, path`)).rows;
    const jobs = [];
    const inboxes = new Map();
    for (const f of rows) {
      const pid = f.chosen_project_id || f.auto_project_id;
      if (!inboxes.has(pid)) {
        // eslint-disable-next-line no-await-in-loop
        const folder = await this.documents.ensureProjectFolder(pid);
        // eslint-disable-next-line no-await-in-loop
        const inbox = await this.documents._ensureChild(driveId, folder.id, INBOX);
        inboxes.set(pid, { folder, inbox });
      }
      const { inbox, folder } = inboxes.get(pid);
      // eslint-disable-next-line no-await-in-loop
      const sub = await this.documents._ensureChild(driveId, inbox.id, f.source === 'offertes' ? 'Offerte' : 'Project');
      jobs.push({ id: f.id, drive: f.source === 'offertes' ? 'Y' : 'W', source: f.path, targetId: sub.id, target: `${folder.name}/${INBOX}/${sub.name}`, files: f.files, bytes: Number(f.bytes) || 0 });
    }
    if (includeArchive) {
      const libRoot = await this.documents.graph.request('GET', `/drives/${driveId}/root?$select=id`);
      const arch = await this.documents._ensureChild(driveId, libRoot.id, ARCHIVE_ROOT);
      const done = await this.documents._ensureChild(driveId, arch.id, 'Afgewerkte projecten');
      jobs.push({ id: 'archief', drive: 'W', source: 'Afgewerkte projecten', targetId: done.id, target: `${ARCHIVE_ROOT}/Afgewerkte projecten`, archive: true });
    }
    return { version: 1, createdAt: new Date().toISOString(), driveId, jobs };
  }

  /** Het script meldt een map als gekopieerd. */
  async markCopied(ids) {
    const nums = (ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length) await this.pool.query('UPDATE nas_folders SET copied_at = now() WHERE id = ANY($1)', [nums]);
    return { ok: true, count: nums.length };
  }

  /** "00 Van NAS" van de gekoppelde projecten sorteren in de vaste submappen (verplaatsen binnen SharePoint). */
  async sort({ max = 40 } = {}) {
    if (!this.documents || !this.documents.configured) throw fail(503, 'De documentenkoppeling met SharePoint is niet ingesteld.');
    const { driveId } = await this.documents.drive();
    const { subfolders } = await this.documents.getSettings();
    const g = this.documents.graph;
    const rows = (await this.pool.query(`SELECT * FROM nas_folders WHERE decision IS DISTINCT FROM 'skip' AND COALESCE(chosen_project_id, auto_project_id) IS NOT NULL
      AND copied_at IS NOT NULL AND sorted_at IS NULL ORDER BY id LIMIT $1`, [max])).rows;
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
      const pid = f.chosen_project_id || f.auto_project_id;
      const res = { moved: 0, kept: 0, perFolder: {} };
      try {
        const folder = await this.documents.ensureProjectFolder(pid);
        const inbox = await this.documents._ensureChild(driveId, folder.id, INBOX);
        const sub = await this.documents._ensureChild(driveId, inbox.id, f.source === 'offertes' ? 'Offerte' : 'Project');
        const targets = {};
        for (const s of subfolders) {
          // eslint-disable-next-line no-await-in-loop
          targets[s] = (await this.documents._ensureChild(driveId, folder.id, s)).id;
        }
        // alle bestanden (ook in submappen) doorlopen
        const stack = [sub.id];
        while (stack.length) {
          const cur = stack.pop();
          // eslint-disable-next-line no-await-in-loop
          for (const it of await listAll(cur)) {
            if (it.folder) { stack.push(it.id); continue; }
            const t = sortTarget(it.name, { category: f.category, folderName: f.name }, subfolders);
            if (!t || !targets[t]) { res.kept += 1; continue; }
            try {
              // eslint-disable-next-line no-await-in-loop
              await g.request('PATCH', `/drives/${driveId}/items/${it.id}?@microsoft.graph.conflictBehavior=rename`, { parentReference: { id: targets[t] } });
              res.moved += 1; res.perFolder[t] = (res.perFolder[t] || 0) + 1;
            } catch (e) { out.errors.push(`${f.name}/${it.name}: ${e.message}`); }
          }
        }
        // eslint-disable-next-line no-await-in-loop
        await this.pool.query('UPDATE nas_folders SET sorted_at = now(), sort_result = $2 WHERE id = $1', [f.id, JSON.stringify(res)]);
        out.folders += 1; out.moved += res.moved; out.kept += res.kept;
      } catch (e) { out.errors.push(`${f.name}: ${e.message}`); }
    }
    const left = (await this.pool.query(`SELECT count(*)::int AS n FROM nas_folders WHERE decision IS DISTINCT FROM 'skip' AND COALESCE(chosen_project_id, auto_project_id) IS NOT NULL AND copied_at IS NOT NULL AND sorted_at IS NULL`)).rows[0].n;
    console.log(`[nas] ${out.folders} map(pen) gesorteerd: ${out.moved} verplaatst, ${out.kept} in ${INBOX}`);
    return { ...out, left };
  }
}

module.exports = { NasMigrationService, parseCsv, customerFolders, matchFolder, sortTarget, INBOX };
