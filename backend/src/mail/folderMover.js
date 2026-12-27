/**
 * Mailmappen in de gedeelde mailbox (shared@ecofinity.eu) mee laten verhuizen met de deal.
 *
 *   Offertes/<klant>              (of Offertes/<categorie>/<klant>, bv. Offertes/PV/<klant>)
 *        └─ deal gewonnen ─►  Lopende projecten/<klant>   (map met ALLE submappen)
 *
 * Koppeling map <-> deal enkel op naam: de klantnaam uit Teamleader (zonder accenten, hoofdletters,
 * leestekens en vormen als BV/NV; "Anke Verleysen" = "Verleysen Anke"). Enkel een EENDUIDIGE match
 * wordt verplaatst; geen of meerdere kandidaten -> niets doen, tonen in Instellingen (daar kan je
 * de juiste map zelf kiezen).
 *
 * Bestaat "Lopende projecten/<klant>" al, dan gaan de inhoud en submappen van de offertemap daarin
 * (samenvoegen); de lege offertemap gaat daarna naar Verwijderde items.
 *
 * Modus (Instellingen): 'preview' (standaard: enkel tonen wat er zou gebeuren), 'on', 'off'.
 * Rechten: Application Mail.ReadWrite op die ene mailbox (RBAC for Applications, zie README).
 */
const SETTINGS_KEY = 'mail_folders';
const MIN_INTERVAL_MS = 20 * 60 * 1000;
const MAX_DEPTH = 3; // Offertes / categorie / klant / (submappen gaan mee met de klantmap)
const MAX_MOVES_PER_RUN = 25;
// enkel deals die recent gewonnen zijn automatisch; oudere deals = twijfel (zelf bevestigen)
const RECENT_DAYS = 30;

const LEGAL = /\b(bv|bvba|nv|vof|comm ?v|cv|cvba|srl|sprl|sa|vzw|bv ?ba|gcv|bva)\b/g;

/** Vergelijkbare vorm van een naam. */
function normName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(LEGAL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** Zelfde woorden in een andere volgorde ("verleysen anke" = "anke verleysen"). */
const sortedKey = (s) => normName(s).split(' ').filter(Boolean).sort().join(' ');

/** Kandidaat-mappen voor een klantnaam in de (platte) mappenlijst. Pure functie. */
function findCandidates(folders, customerName) {
  const n = normName(customerName);
  if (!n || n.length < 3) return [];
  const s = sortedKey(customerName);
  return folders.filter((f) => f.norm === n || (s.includes(' ') && f.sorted === s));
}

class FolderMover {
  /**
   * getOpenCustomers: async () => klantnamen met een OPENSTAANDE deal (offerte) in Teamleader.
   * Heeft een klant nog een openstaande offerte, dan hoort de map onder Offertes mogelijk daarbij
   * en wordt ze nooit automatisch verplaatst.
   */
  constructor({ graph, pool, mailbox, sourceName = 'Offertes', targetName = 'Lopende projecten', getOpenCustomers = null }) {
    this.getOpenCustomers = getOpenCustomers;
    this.graph = graph;
    this.pool = pool;
    this.mailbox = String(mailbox || '').trim().toLowerCase();
    this.sourceName = sourceName;
    this.targetName = targetName;
    this._running = false;
    this._lastAt = 0;
    this.lastRun = null;
  }

  get configured() { return !!(this.mailbox && this.graph && this.graph.configured); }

  _u(path) { return `/users/${encodeURIComponent(this.mailbox)}${path}`; }

  async getSettings() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    return { mode: ['on', 'off', 'preview'].includes(v.mode) ? v.mode : 'preview' };
  }

  async saveSettings({ mode }) {
    if (!['on', 'off', 'preview'].includes(mode)) throw Object.assign(new Error('Ongeldige modus.'), { status: 400 });
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify({ mode })]);
    this._lastAt = 0; // volgende ronde meteen
    return { mode };
  }

  async _children(folderId) {
    const out = [];
    let url = this._u(`/mailFolders/${encodeURIComponent(folderId)}/childFolders?$top=250&$select=id,displayName,childFolderCount,totalItemCount`);
    for (let i = 0; i < 20 && url; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this.graph.request('GET', url);
      out.push(...((j && j.value) || []));
      url = j && j['@odata.nextLink'];
    }
    return out;
  }

  /** Map op het hoogste niveau van de mailbox (naast Postvak IN). */
  async _topFolder(name) {
    const list = await this._children('msgfolderroot');
    const hit = list.filter((f) => normName(f.displayName) === normName(name));
    if (hit.length !== 1) throw Object.assign(new Error(hit.length ? `meerdere mappen "${name}" in ${this.mailbox}` : `map "${name}" niet gevonden in ${this.mailbox}`), { status: 404 });
    return hit[0];
  }

  /** Alle mappen onder Offertes tot MAX_DEPTH, plat, met pad. */
  async _sourceTree(root) {
    const flat = [];
    const walk = async (folder, path, depth) => {
      if (depth > MAX_DEPTH || !folder.childFolderCount) return;
      const kids = await this._children(folder.id);
      for (const k of kids) {
        const p = `${path}/${k.displayName}`;
        flat.push({ id: k.id, name: k.displayName, path: p, norm: normName(k.displayName), sorted: sortedKey(k.displayName), depth, children: k.childFolderCount || 0, items: k.totalItemCount || 0 });
        // eslint-disable-next-line no-await-in-loop
        await walk(k, p, depth + 1);
      }
    };
    await walk(root, root.displayName, 1);
    return flat;
  }

  async _record(dealId, status, folderPath, detail, candidateId = null) {
    await this.pool.query(
      `INSERT INTO mail_folder_moves (deal_id, status, folder_path, detail, updated_at, moved_at, candidate_id)
       VALUES ($1,$2,$3,$4, now(), CASE WHEN $2 = 'moved' THEN now() ELSE NULL END, $5)
       ON CONFLICT (deal_id) DO UPDATE SET status = EXCLUDED.status, folder_path = EXCLUDED.folder_path,
         detail = EXCLUDED.detail, updated_at = now(), moved_at = COALESCE(EXCLUDED.moved_at, mail_folder_moves.moved_at),
         candidate_id = EXCLUDED.candidate_id`,
      [dealId, status, folderPath || null, detail ? String(detail).slice(0, 1000) : null, candidateId]);
  }

  /** Gewonnen deals met een lopend (niet afgewerkt) project, of nog zonder project. */
  async _wonDeals() {
    const r = await this.pool.query(
      `SELECT d.deal_id, d.customer, d.title, d.deal_closed_at, m.status AS move_status
       FROM deals d
       LEFT JOIN projects p ON p.deal_id = d.deal_id
       LEFT JOIN mail_folder_moves m ON m.deal_id = d.deal_id
       WHERE COALESCE(p.closed, FALSE) = FALSE AND d.deal_id NOT LIKE 'regie-%'
       ORDER BY d.deal_closed_at DESC`);
    return r.rows;
  }

  /** Map verplaatsen; bestaat er al een gelijknamige map in het doel, dan samenvoegen. */
  async _moveInto(folder, targetRoot) {
    const existing = (await this._children(targetRoot.id)).filter((f) => normName(f.displayName) === normName(folder.name));
    if (!existing.length) {
      await this.graph.request('POST', this._u(`/mailFolders/${encodeURIComponent(folder.id)}/move`), { destinationId: targetRoot.id });
      return { merged: false };
    }
    await this._merge(folder.id, existing[0].id);
    return { merged: true };
  }

  async _merge(srcId, dstId) {
    // submappen: verplaatsen, of recursief samenvoegen bij dezelfde naam
    const [srcKids, dstKids] = await Promise.all([this._children(srcId), this._children(dstId)]);
    for (const k of srcKids) {
      const same = dstKids.find((d) => normName(d.displayName) === normName(k.displayName));
      // eslint-disable-next-line no-await-in-loop
      if (same) await this._merge(k.id, same.id);
      // eslint-disable-next-line no-await-in-loop
      else await this.graph.request('POST', this._u(`/mailFolders/${encodeURIComponent(k.id)}/move`), { destinationId: dstId });
    }
    // mails
    for (let guard = 0; guard < 100; guard += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this.graph.request('GET', this._u(`/mailFolders/${encodeURIComponent(srcId)}/messages?$top=50&$select=id`));
      const ids = ((j && j.value) || []).map((m) => m.id);
      if (!ids.length) break;
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        await this.graph.request('POST', this._u(`/messages/${encodeURIComponent(id)}/move`), { destinationId: dstId });
      }
    }
    // lege map opruimen (gaat naar Verwijderde items, dus herstelbaar)
    const left = await this.graph.request('GET', this._u(`/mailFolders/${encodeURIComponent(srcId)}?$select=totalItemCount,childFolderCount`));
    if (left && !left.totalItemCount && !left.childFolderCount) await this.graph.request('DELETE', this._u(`/mailFolders/${encodeURIComponent(srcId)}`));
  }

  /** Eén ronde. force = minimale tussentijd negeren. */
  async run({ force = false } = {}) {
    if (!this.configured) return { skipped: true, reason: 'niet ingesteld' };
    if (this._running) return { skipped: true, reason: 'ronde loopt al' };
    if (!force && Date.now() - this._lastAt < MIN_INTERVAL_MS) return { skipped: true, reason: 'te kort na vorige ronde' };
    const { mode } = await this.getSettings();
    if (mode === 'off') return { skipped: true, reason: 'uitgeschakeld' };
    this._running = true;
    this._lastAt = Date.now();
    const stats = { at: new Date().toISOString(), mode, folders: 0, moved: 0, wouldMove: 0, notFound: 0, ambiguous: 0, errors: [] };
    try {
      const [source, target] = await Promise.all([this._topFolder(this.sourceName), this._topFolder(this.targetName)]);
      const tree = await this._sourceTree(source);
      stats.folders = tree.length;
      const deals = (await this._wonDeals()).filter((d) => !['moved', 'skipped'].includes(d.move_status));
      // klanten met een openstaande offerte: zonder die lijst niets verplaatsen (veiligheid)
      if (!this.getOpenCustomers) throw new Error('lijst met openstaande offertes niet beschikbaar');
      const openNames = (await this.getOpenCustomers()).filter(Boolean);
      const openKeys = new Set(openNames.map(normName));
      const openSorted = new Set(openNames.map(sortedKey).filter((k) => k.includes(' ')));
      const hasOpenQuote = (name) => openKeys.has(normName(name)) || openSorted.has(sortedKey(name));
      const recentFrom = Date.now() - RECENT_DAYS * 864e5;
      // klanten die al een map in Lopende projecten hebben (bv. tweede deal van dezelfde klant)
      const inTarget = (await this._children(target.id)).map((f) => ({ norm: normName(f.displayName), sorted: sortedKey(f.displayName), path: `${this.targetName}/${f.displayName}` }));
      let moves = 0;
      for (const d of deals) {
        const cands = findCandidates(tree, d.customer);
        // een map in een gevonden kandidaat (zelfde naam als submap) telt niet dubbel
        const top = cands.filter((c) => !cands.some((o) => o !== c && c.path.startsWith(`${o.path}/`)));
        if (!top.length) {
          const already = findCandidates(inTarget, d.customer);
          if (already.length === 1) {
            // eslint-disable-next-line no-await-in-loop
            await this._record(d.deal_id, 'moved', already[0].path, 'map stond al in Lopende projecten');
            continue;
          }
          stats.notFound += 1;
          // eslint-disable-next-line no-await-in-loop
          if (d.move_status !== 'notfound') await this._record(d.deal_id, 'notfound', null, `geen map "${d.customer}" in ${this.sourceName}`);
          continue;
        }
        if (top.length > 1) {
          stats.ambiguous += 1;
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'ambiguous', null, top.map((c) => c.path).join(' | '));
          continue;
        }
        const f = top[0];
        // twijfel: klant heeft ook een openstaande offerte -> map hoort mogelijk bij die offerte
        if (hasOpenQuote(d.customer)) {
          stats.ambiguous += 1;
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'ambiguous', f.path, 'klant heeft ook een openstaande offerte in Teamleader — de map hoort mogelijk bij die offerte', f.id);
          continue;
        }
        // twijfel: deal al lang gewonnen -> map is waarschijnlijk van een latere offerte
        const won = d.deal_closed_at ? new Date(d.deal_closed_at).getTime() : 0;
        if (!won || won < recentFrom) {
          stats.ambiguous += 1;
          const when = won ? new Date(won).toLocaleDateString('nl-BE', { timeZone: 'Europe/Brussels' }) : 'onbekende datum';
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'ambiguous', f.path, `deal gewonnen op ${when} (meer dan ${RECENT_DAYS} dagen geleden) — zelf bevestigen`, f.id);
          continue;
        }
        if (mode === 'preview') {
          stats.wouldMove += 1;
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'preview', f.path, `zou naar ${this.targetName}/${f.name} gaan`);
          continue;
        }
        if (moves >= MAX_MOVES_PER_RUN) break;
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await this._moveInto(f, target);
          moves += 1; stats.moved += 1;
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'moved', f.path, `→ ${this.targetName}/${f.name}${r.merged ? ' (samengevoegd met bestaande map)' : ''}`);
          console.log(`[mailmappen] ${f.path} → ${this.targetName}${r.merged ? ' (samengevoegd)' : ''} (deal ${d.deal_id})`);
          tree.splice(tree.indexOf(f), 1);
        } catch (err) {
          stats.errors.push(`${f.path}: ${err.message}`);
          // eslint-disable-next-line no-await-in-loop
          await this._record(d.deal_id, 'error', f.path, err.message);
        }
      }
    } catch (err) {
      stats.errors.push(err.message);
      console.warn('[mailmappen] ronde mislukt:', err.message);
    } finally { this._running = false; }
    this.lastRun = stats;
    if (stats.moved || stats.errors.length) console.log(`[mailmappen] ${stats.moved} verplaatst, ${stats.wouldMove} voorbeeld, ${stats.notFound} niet gevonden, ${stats.ambiguous} twijfel${stats.errors.length ? ` · fouten: ${stats.errors.slice(0, 3).join(' | ')}` : ''}`);
    return stats;
  }

  /** Overzicht voor Instellingen. */
  async overview() {
    const r = await this.pool.query(
      `SELECT m.deal_id, m.status, m.folder_path, m.detail, m.updated_at, m.moved_at, m.candidate_id, d.customer, d.title, d.deal_closed_at
       FROM mail_folder_moves m JOIN deals d ON d.deal_id = m.deal_id
       LEFT JOIN projects p ON p.deal_id = d.deal_id
       WHERE (m.status = 'moved' AND m.moved_at > now() - interval '30 days')
          OR (m.status NOT IN ('moved', 'skipped') AND COALESCE(p.closed, FALSE) = FALSE)
       ORDER BY d.deal_closed_at DESC LIMIT 400`).catch(() => ({ rows: [] }));
    const settings = await this.getSettings();
    return { mailbox: this.mailbox || null, configured: this.configured, ...settings, source: this.sourceName, target: this.targetName, lastRun: this.lastRun, items: r.rows };
  }

  /** Mappen onder Offertes (voor de keuzelijst bij "niet gevonden"/"twijfel"). */
  async listSourceFolders() {
    const source = await this._topFolder(this.sourceName);
    return (await this._sourceTree(source)).map((f) => ({ id: f.id, path: f.path }));
  }

  /** Zelf gekozen map voor een deal verplaatsen (ook in voorbeeldmodus: expliciete actie). */
  async moveManual(dealId, folderId) {
    if (!this.configured) throw Object.assign(new Error('Niet ingesteld.'), { status: 503 });
    const source = await this._topFolder(this.sourceName);
    const target = await this._topFolder(this.targetName);
    const f = (await this._sourceTree(source)).find((x) => x.id === folderId);
    if (!f) throw Object.assign(new Error(`Die map staat niet (meer) onder ${this.sourceName}.`), { status: 404 });
    const r = await this._moveInto(f, target);
    await this._record(dealId, 'moved', f.path, `→ ${this.targetName}/${f.name}${r.merged ? ' (samengevoegd met bestaande map)' : ''} (zelf gekozen)`);
    return { ok: true, path: f.path, merged: r.merged };
  }

  /** Deal overslaan (geen map nodig). */
  async skip(dealId) {
    await this._record(dealId, 'skipped', null, 'overgeslagen (zelf aangeduid)');
    return { ok: true };
  }
}

module.exports = { FolderMover, findCandidates, normName, sortedKey };
