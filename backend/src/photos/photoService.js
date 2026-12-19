const { graphError } = require('../m365/graphClient');

/**
 * Foto's bij herstellingen en uitleningen. Bestanden staan in SharePoint (zelfde site als de
 * documenten), in een eigen hoofdmap:
 *   Werkplaats / Herstellingen / HST-2026-0001 Hilti TE 30
 *   Werkplaats / Uitleningen  / UIT-0012 Familie Peeters - Bouwdroger
 *   Werkplaats / Bestellingen / BST-0005 Kabelbinders 200 mm
 * De database bewaart enkel de verwijzing (tabel photos), zodat de cockpit en de app ze snel tonen.
 */
const ROOT = 'Werkplaats';
const KINDS = {
  herstelling: { folder: 'Herstellingen', table: 'repairs', label: (r) => `${r.ref || `HST-${r.id}`} ${r.brand || ''} ${r.model || ''}`, event: { table: 'repair_events', fk: 'repair_id' } },
  retour: { folder: 'Retours', table: 'supplier_returns', label: (r) => `${r.ref || `RET-${r.id}`} ${r.supplier_name || ''} - ${r.item || ''}`, event: { table: 'supplier_return_events', fk: 'return_id' } },
  uitlening: { folder: 'Uitleningen', table: 'loans', label: (r) => `UIT-${String(r.id).padStart(4, '0')} ${r.customer_name || ''} - ${r.item || ''}` },
  bestelling: { folder: 'Bestellingen', table: 'reorder_requests', label: (r) => `BST-${String(r.id).padStart(4, '0')} ${r.description || ''}` },
  risico: { folder: 'Risicoanalyses', table: 'site_assessments', label: (r) => `LMRA-${String(r.id).padStart(4, '0')} ${r.customer || ''}` },
  punt: { folder: 'Openstaande punten', table: 'open_points', label: (r) => `PNT-${String(r.id).padStart(4, '0')} ${r.customer || ''}` },
  interventie: { folder: 'Interventies', table: 'interventions', label: (r) => `INT-${String(r.id).padStart(4, '0')} ${r.customer_name || ''}` },
  werkbon: { folder: 'Werkbonnen', table: 'work_orders', label: (r) => `WB-${String(r.id).padStart(4, '0')} ${r.customer_name || ''}` },
  bezoek: { folder: 'Bezoeksverslagen', table: 'visit_reports', label: (r) => `BV-${String(r.id).padStart(4, '0')} ${r.customer_name || ''}` },
  // foto's bij een afspraak, nog zonder verslag of werkbon (verhuizen daarheen zodra dat bewaard wordt)
  afspraak: { folder: 'Afspraken', table: 'event_photo_sets', label: (r) => `AFS-${String(r.id).padStart(4, '0')} ${r.customer_name || ''} ${r.event_date ? String(r.event_date instanceof Date ? r.event_date.toISOString() : r.event_date).slice(0, 10) : ''}` },
};
const MAX_BYTES = 4 * 1024 * 1024; // de app/cockpit verkleint vooraf; enkele upload naar Graph
const TYPES = [
  { ext: 'jpg', mime: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'png', mime: 'image/png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: 'webp', mime: 'image/webp', test: (b) => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' },
];

function safeName(name) {
  return String(name || '').replace(/["*:<>?/\\|#%\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 100) || 'item';
}

const fail = (status, message) => graphError(status, message);
const canManage = (user) => !user || ['admin', 'supervisor'].includes(user.role);

class PhotoService {
  constructor({ pool, graph, documents }) {
    this.pool = pool;
    this.graph = graph;
    this.documents = documents; // levert drive() en _ensureChild() (zelfde SharePoint-site)
  }

  get configured() { return !!(this.documents && this.documents.configured); }

  static kind(k) {
    const def = KINDS[k];
    if (!def) throw fail(400, 'Onbekend soort item.');
    return def;
  }

  static detectType(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    return TYPES.find((t) => t.test(buf)) || null;
  }

  async _entity(kind, id) {
    const def = PhotoService.kind(kind);
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldig ID.');
    const r = await this.pool.query(`SELECT * FROM ${def.table} WHERE id = $1`, [n]);
    if (!r.rows.length) throw fail(404, 'Niet gevonden.');
    return { def, row: r.rows[0], id: n };
  }

  async _folder(kind, def, row) {
    const { driveId } = await this.documents.drive();
    const known = (await this.pool.query('SELECT folder_id FROM photo_folders WHERE kind = $1 AND entity_id = $2', [kind, row.id])).rows[0];
    if (known) {
      try { return { driveId, folderId: (await this.graph.request('GET', `/drives/${driveId}/items/${known.folder_id}?$select=id`)).id }; } catch (e) {
        if (e.status !== 404) throw e; // map verwijderd in SharePoint -> opnieuw aanmaken
      }
    }
    const libRoot = await this.graph.request('GET', `/drives/${driveId}/root?$select=id`);
    const root = await this.documents._ensureChild(driveId, libRoot.id, ROOT);
    const sub = await this.documents._ensureChild(driveId, root.id, def.folder);
    const folder = await this.documents._ensureChild(driveId, sub.id, safeName(def.label(row)));
    await this.pool.query(
      `INSERT INTO photo_folders (kind, entity_id, folder_id) VALUES ($1,$2,$3)
       ON CONFLICT (kind, entity_id) DO UPDATE SET folder_id = EXCLUDED.folder_id`, [kind, row.id, folder.id]);
    return { driveId, folderId: folder.id };
  }

  async list(kind, id) {
    const { id: n } = await this._entity(kind, id);
    return (await this.pool.query(
      'SELECT id, name, size, caption, created_by, created_at FROM photos WHERE kind = $1 AND entity_id = $2 ORDER BY created_at ASC, id ASC', [kind, n])).rows;
  }

  /** Aantal foto's per item (voor de lijsten). */
  async counts(kind) {
    PhotoService.kind(kind);
    const r = await this.pool.query('SELECT entity_id, count(*)::int AS n FROM photos WHERE kind = $1 GROUP BY entity_id', [kind]);
    return Object.fromEntries(r.rows.map((x) => [x.entity_id, x.n]));
  }

  async upload(kind, id, buffer, { caption, user } = {}) {
    if (!this.configured) throw fail(503, 'Foto\'s opslaan kan pas als de koppeling met SharePoint ingesteld is.');
    // foto bij een afspraak waarvoor intussen al een verslag/werkbon bestaat (bv. later geüpload uit de wachtrij) -> daar meteen bij
    if (kind === 'afspraak') {
      const target = await this._eventTarget(id);
      if (target) { kind = target.kind; id = target.id; }
    }
    const { def, row } = await this._entity(kind, id);
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw fail(400, 'Lege foto.');
    if (buffer.length > MAX_BYTES) throw fail(413, 'Foto te groot (max. 4 MB).');
    const type = PhotoService.detectType(buffer);
    if (!type) throw fail(400, 'Enkel foto\'s (JPG, PNG of WebP).');
    const { driveId, folderId } = await this._folder(kind, def, row);
    const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Brussels', dateStyle: 'short', timeStyle: 'medium' }).format(new Date()).replace(/[: ]/g, '-');
    const name = `${stamp}.${type.ext}`;
    const item = await this.graph.request('PUT',
      `/drives/${driveId}/items/${folderId}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=rename`,
      buffer, { raw: true, headers: { 'Content-Type': type.mime } });
    const author = (user && user.name) || null;
    const cap = caption ? String(caption).trim().slice(0, 200) || null : null;
    const ins = await this.pool.query(
      `INSERT INTO photos (kind, entity_id, drive_item_id, name, size, web_url, caption, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name, size, caption, created_by, created_at`,
      [kind, row.id, item.id, item.name || name, buffer.length, item.webUrl || null, cap, author]);
    if (def.event) {
      await this.pool.query(`INSERT INTO ${def.event.table} (${def.event.fk}, event, detail, author) VALUES ($1,$2,$3,$4)`, [row.id, 'foto toegevoegd', cap, author]);
    }
    return ins.rows[0];
  }

  /** Verslag of werkbon dat al bij de afspraak van deze fotoset hoort, of null. */
  async _eventTarget(setId) {
    const n = parseInt(setId, 10);
    if (!(n > 0)) return null;
    const set = (await this.pool.query('SELECT event_id FROM event_photo_sets WHERE id = $1', [n])).rows[0];
    if (!set) return null;
    const vr = (await this.pool.query('SELECT id FROM visit_reports WHERE event_id = $1', [set.event_id]).catch(() => ({ rows: [] }))).rows[0];
    if (vr) return { kind: 'bezoek', id: Number(vr.id) };
    const wo = (await this.pool.query("SELECT id FROM work_orders WHERE source = 'planning' AND event_id = $1", [set.event_id]).catch(() => ({ rows: [] }))).rows[0];
    if (wo) return { kind: 'werkbon', id: Number(wo.id) };
    return null;
  }

  /** Fotoset voor een afspraak (aanmaken als ze nog niet bestaat). */
  async eventSet(eventId, info = {}, user = null) {
    const ev = String(eventId || '');
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(ev)) throw fail(400, 'Ongeldige afspraak.');
    const r = await this.pool.query(
      `INSERT INTO event_photo_sets (event_id, title, customer_name, event_date, created_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (event_id) DO UPDATE SET title = COALESCE(EXCLUDED.title, event_photo_sets.title) RETURNING id`,
      [ev, info.title ? String(info.title).slice(0, 200) : null, info.customer ? String(info.customer).slice(0, 200) : null,
        /^\d{4}-\d{2}-\d{2}$/.test(String(info.date || '')) ? info.date : null, (user && user.name) || null]);
    return { id: Number(r.rows[0].id) };
  }

  async _photo(photoId) {
    const n = parseInt(photoId, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldige foto.');
    const r = await this.pool.query('SELECT * FROM photos WHERE id = $1', [n]);
    if (!r.rows.length) throw fail(404, 'Foto niet gevonden.');
    return r.rows[0];
  }

  /** Beeld zelf (miniatuur of groot), via de backend want <img> kan geen Bearer-token meesturen. */
  async image(photoId, size = 'medium') {
    const p = await this._photo(photoId);
    const { driveId } = await this.documents.drive();
    const path = size === 'original'
      ? `/drives/${driveId}/items/${p.drive_item_id}/content`
      : `/drives/${driveId}/items/${p.drive_item_id}/thumbnails/0/${size === 'large' ? 'large' : 'medium'}/content`;
    const token = await this.graph.token();
    const res = await this.graph.fetch(`https://graph.microsoft.com/v1.0${path}`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow' });
    if (!res.ok) throw fail(res.status === 404 ? 404 : 502, `Foto ophalen mislukt (${res.status}).`);
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'image/jpeg' };
  }

  /** Verwijderen: wie de foto nam, of een supervisor/beheerder. Gaat naar de SharePoint-prullenbak. */
  async remove(photoId, user) {
    const p = await this._photo(photoId);
    if (!canManage(user) && !(user && user.name && user.name === p.created_by)) throw fail(403, 'Enkel wie de foto nam (of een supervisor) kan ze verwijderen.');
    const { driveId } = await this.documents.drive();
    try { await this.graph.request('DELETE', `/drives/${driveId}/items/${p.drive_item_id}`); } catch (e) { if (e.status !== 404) throw e; }
    await this.pool.query('DELETE FROM photos WHERE id = $1', [p.id]);
    const pdef = KINDS[p.kind];
    if (pdef && pdef.event) {
      await this.pool.query(`INSERT INTO ${pdef.event.table} (${pdef.event.fk}, event, detail, author) VALUES ($1,$2,$3,$4)`, [p.entity_id, 'foto verwijderd', p.caption, (user && user.name) || null]);
    }
    return { ok: true };
  }
}

/**
 * Foto's van een afspraak (genomen in de app vóór het verslag bestond) verhuizen naar het bewaarde
 * bezoeksverslag of de werkbon. q = (sql, params) => pool.query.
 */
async function attachEventPhotos(q, eventId, kind, id) {
  const set = (await q('SELECT id FROM event_photo_sets WHERE event_id = $1', [String(eventId)]).catch(() => ({ rows: [] }))).rows[0];
  if (!set) return 0;
  const r = await q("UPDATE photos SET kind = $1, entity_id = $2 WHERE kind = 'afspraak' AND entity_id = $3", [kind, id, set.id]).catch(() => ({ rowCount: 0 }));
  return r.rowCount || 0;
}

/** Id van de fotoset van een afspraak (of null). */
async function eventPhotoSetId(q, eventId) {
  const r = (await q('SELECT id FROM event_photo_sets WHERE event_id = $1', [String(eventId)]).catch(() => ({ rows: [] }))).rows[0];
  return r ? Number(r.id) : null;
}

module.exports = { attachEventPhotos, eventPhotoSetId, PhotoService, KINDS, MAX_BYTES };
