/**
 * Eigen machines: waar hoort elk toestel te zitten, en welke handleiding en veiligheidskaart horen erbij?
 * (Steven, 1/1/2027; eerste lijst uit "Lijst Machines Voertuigen Versie 2025.xlsx".)
 * De documenten staan in SharePoint onder Handleidingen / Machines en worden herkend aan het artikelnummer in de bestandsnaam.
 */
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max); return s && !/^[….\s]+$/.test(s) ? s : null; };
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const stemOf = (name) => String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '');
const isSafety = (name) => /veiligheid|steekkaart|\bvik?\b/i.test(name);
const ROOT = /^machines?$/i;
/** Accu's en laders: wel in de lijst per voertuig, maar apart van de machines. */
const isAccessory = (name) => /^accu\s*\d*$|accu[\s-]*lader/i.test(String(name || '').trim());

/** Handleidingen die bij dit toestel horen (pure functie, getest). files = [{ id, name, path }] onder Machines. */
function manualsFor(m, files) {
  const key = norm(m.manual || m.model); if (key.length < 3 || (!m.manual && !/\d/.test(key))) return [];
  const hits = files.filter((f) => !isSafety(f.name)).map((f) => {
    const stem = norm(stemOf(f.name)); const brand = norm(f.path.split(' / ')[1]); const bare = brand && stem.startsWith(brand) ? stem.slice(brand.length) : stem;
    if (stem === key || bare === key) return [f, 2];
    if ((m.manual || key.length >= 4) && stem.includes(key)) return [f, 1];
    return bare.length >= 4 && /\d/.test(bare) && key.includes(bare) ? [f, 1] : null;
  }).filter(Boolean);
  const exact = hits.filter((h) => h[1] === 2); const use = exact.length ? exact : hits;
  return use.length > 2 ? [] : use.map((h) => h[0]); // past het op van alles, dan is het geen echte herkenning
}

const cardKey = (s) => norm(String(s || '').replace(/\(.*?\)/g, ' ').replace(/^\s*accu\b/i, ' ').replace(/\s\d+$/, ''));
/** Veiligheidskaart: in dezelfde map als de handleiding, anders de kaart met dezelfde naam als het toestel. */
function safetyFor(m, manuals, files) {
  const cards = files.filter((f) => isSafety(f.name)); const near = cards.filter((c) => manuals.some((x) => x.path === c.path)); if (near.length) return near;
  const key = cardKey(m.name); if (key.length < 5) return [];
  const named = cards.map((c) => [c, norm(stemOf(c.name).replace(/veiligheids(instructie)?kaart(en)?/i, ''))]);
  const same = named.filter(([, k]) => k === key); if (same.length) return same.map((x) => x[0]).slice(0, 1);
  return named.filter(([, k]) => k.length >= 5 && (k.includes(key) || key.includes(k))).map((x) => x[0]).slice(0, 1);
}

class MachineService {
  constructor({ pool, manuals }) { this.pool = pool; this.manuals = manuals; }

  async _rows() {
    return (await this.pool.query(`SELECT m.id, m.brand, m.name, m.model, m.serial, m.manual, m.note, m.location_id AS "locationId", l.name AS location, l.note AS "locationNote"
      FROM machines m LEFT JOIN repair_locations l ON l.id = m.location_id ORDER BY l.sort_order, lower(l.name), m.sort_order, m.id`)).rows.map((r) => ({ ...r, accessory: isAccessory(r.name) }));
  }

  /** Alles onder Handleidingen / Machines. fresh = de bewaarde boom negeren. SharePoint even onbereikbaar: de locaties blijven werken. */
  async _tree(fresh = false) {
    if (!this.manuals || !this.manuals.configured) return [];
    if (fresh) this.manuals._tree = null;
    const { driveId } = await this.manuals.drive();
    return (await this.manuals._whole(driveId)).filter((x) => ROOT.test(x.path.split(' / ')[0] || (x.isFolder ? x.name : '')));
  }

  async _docs() {
    try { return (await this._tree()).filter((x) => !x.isFolder); } catch (e) { console.warn('[machines] handleidingen:', e.message); return []; }
  }

  _view(m, files) {
    const manuals = manualsFor(m, files); const v = (f) => ({ id: f.id, name: f.name });
    return { ...m, docs: manuals.map(v), safety: safetyFor(m, manuals, files).map(v) };
  }

  async list() {
    const [rows, files, loc] = await Promise.all([this._rows(), this._docs(), this.pool.query('SELECT id, name, note FROM repair_locations WHERE active ORDER BY sort_order, lower(name)')]);
    return { items: rows.map((m) => this._view(m, files)), locations: loc.rows };
  }

  async get(id) {
    const { items } = await this.list(); const me = items.find((x) => x.id === Number(id)); if (!me) throw fail(404, 'Deze machine staat niet meer in de lijst.');
    const same = me.model ? items.filter((x) => x.id !== me.id && norm(x.model) === norm(me.model)) : [];
    return { machine: me, same: me.accessory ? [] : same };
  }

  /** Alle toestellen die horen bij een map of bestand van Handleidingen / Machines (ook het doel van een QR-code op een map). */
  async forItem(itemId) {
    const find = (t) => t.find((x) => x.id === itemId); let tree = await this._tree(); if (!find(tree)) tree = await this._tree(true);
    const item = find(tree); if (!item) return { inMachines: false, item: null, units: [], docs: [], safety: [] };
    const files = tree.filter((x) => !x.isFolder); const full = [item.path, item.name].filter(Boolean).join(' / '); const v = (f) => ({ id: f.id, name: f.name });
    const top = item.isFolder && !item.path; const inside = item.isFolder ? files.filter((f) => f.path === full || f.path.startsWith(`${full} / `)) : [item]; const ids = new Set(inside.filter((f) => !isSafety(f.name)).map((f) => f.id));
    const units = top ? [] : (await this._rows()).map((m) => this._view(m, files)).filter((m) => m.docs.some((d) => ids.has(d.id)));
    const safety = item.isFolder ? [] : files.filter((f) => isSafety(f.name) && f.path === item.path);
    return { inMachines: true, item: { id: item.id, name: item.name, isFolder: item.isFolder, path: item.path }, units, docs: item.isFolder ? [] : [v(item)], safety: safety.length ? safety.map(v) : (units[0] || { safety: [] }).safety };
  }

  async save(id, b = {}, user = null) {
    const name = text(b.name, 160); if (!name) throw fail(400, 'Vul een omschrijving in (bv. Haakse slijper).');
    const loc = b.locationId ? Number(b.locationId) : null;
    if (loc && !(await this.pool.query('SELECT 1 FROM repair_locations WHERE id = $1', [loc])).rows.length) throw fail(400, 'Deze locatie bestaat niet.');
    const vals = [text(b.brand, 80), name, text(b.model, 80), text(b.serial, 80), loc, text(b.manual, 120), text(b.note, 300), user];
    const r = id ? await this.pool.query('UPDATE machines SET brand=$1, name=$2, model=$3, serial=$4, location_id=$5, manual=$6, note=$7, updated_by=$8, updated_at=now() WHERE id=$9 RETURNING id', [...vals, id])
      : await this.pool.query('INSERT INTO machines (brand, name, model, serial, location_id, manual, note, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', vals);
    if (!r.rows.length) throw fail(404, 'Machine niet gevonden.');
    return { ok: true, id: r.rows[0].id };
  }

  async remove(id) { const r = await this.pool.query('DELETE FROM machines WHERE id = $1', [id]); if (!r.rowCount) throw fail(404, 'Machine niet gevonden.'); return { ok: true }; }

  /** Eerste lijst inlezen: { locations: [{ name, note, items: [...] }] }. Enkel als er nog geen machines zijn, zo komt er nooit iets dubbel. */
  async importList(locations, user = null) {
    if (!Array.isArray(locations) || !locations.length || locations.length > 50) throw fail(400, 'Ongeldige lijst.');
    const c = await this.pool.connect(); let n = 0;
    try {
      await c.query('BEGIN'); await c.query('LOCK TABLE machines IN EXCLUSIVE MODE');
      if ((await c.query('SELECT 1 FROM machines LIMIT 1')).rows.length) throw fail(409, 'Er staan al machines in de lijst. Pas ze aan in de cockpit.');
      for (const [i, l] of locations.entries()) {
        const name = text(l.name, 120); if (!name) throw fail(400, 'Een locatie heeft geen naam.');
        /* eslint-disable no-await-in-loop */
        const loc = (await c.query('INSERT INTO repair_locations (name, note, sort_order) VALUES ($1,$2,$3) ON CONFLICT (name) DO UPDATE SET active = TRUE RETURNING id', [name, text(l.note, 200), i + 1])).rows[0].id;
        for (const [k, m] of (l.items || []).slice(0, 500).entries()) {
          const d = text(m.name, 160); if (!d) continue; // eslint-disable-line no-continue
          await c.query('INSERT INTO machines (brand, name, model, serial, location_id, manual, note, sort_order, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [text(m.brand, 80), d, text(m.model, 80), text(m.serial, 80), loc, text(m.manual, 120), text(m.note, 300), k, user]); n += 1;
        }
        /* eslint-enable no-await-in-loop */
      }
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    return { ok: true, count: n };
  }
}

module.exports = { MachineService, manualsFor, safetyFor, isAccessory };
