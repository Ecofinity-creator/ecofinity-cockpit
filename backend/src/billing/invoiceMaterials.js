/**
 * Al gefactureerd materiaal per klant, uit de lijnen van de Teamleader-facturen (ook facturen zonder project).
 * De lijnen staan bij de factuur in tl_invoices.lines; het facturatieoverzicht leest ze op de achtergrond in, en
 * wat bij deze klant nog ontbreekt (of een concept is) wordt bij het openen opgehaald. Leest enkel uit Teamleader.
 */
const fail = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const amt = (m) => (m && m.amount != null ? Number(m.amount) : null);
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const DRAFT_FRESH_MS = 2 * 60 * 1000;
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** "R9F64216: RESI9 automaat" -> code + omschrijving; "Verplaatsing: Verplaatsing" -> één keer. Enkel de eerste regel. */
function splitCode(text) {
  const first = String(text || '').split('\n')[0].trim(); const m = /^(\S{2,30}):\s+(.+)$/.exec(first);
  if (!m) return { code: null, description: first };
  if (fold(m[1]) === fold(m[2])) return { code: null, description: m[2] };
  return /\d/.test(m[1]) ? { code: m[1], description: m[2] } : { code: null, description: m[1].length > 2 && fold(m[2]).startsWith(fold(m[1])) ? m[2] : first };
}

/**
 * Soort van een factuurlijn. Teamleader kent geen soort "materiaal": alles wat niet duidelijk iets anders is, geldt als
 * materiaal (liever een lijn te veel tonen dan er een verbergen). Fouten zijn per omschrijving te verbeteren.
 */
function lineKind(description, quantity) {
  const d = fold(description);
  if (!d || !Number(quantity) || /^(documentatie|onderhoud|opmerking(alg)?)\b|^wachten\b/.test(d)) return 'nota';
  if (/^((saldo|voorschot|schijf)\s+)?\d{1,3}([.,]\d+)?\s?%/.test(d) || /^(voorschot|saldo|bij (bestelling|levering)|uitvoering (ingepland|afgewerkt)|administratie afgewerkt)\b/.test(d)) return 'schijf';
  if (/verplaatsing|vervoerskost|voorrijkost|transportkost|kilometervergoeding/.test(d)) return 'verplaatsing';
  if (/werkuren?|werkuur|regie ?-?uren|^uren\b|^werk\b|arbeidsloon|^arbeid\b|^diamantboring\b|^service$/.test(d)) return 'uren';
  return 'materiaal';
}

/** grouped_lines van Teamleader -> compacte lijnen om te bewaren. */
function compactLines(grouped) {
  return (grouped || []).flatMap((g) => (g.line_items || []).map((l) => {
    const q = Number(l.quantity) || 0; const p = amt(l.unit_price) || 0; const t = l.total ? amt(l.total.tax_exclusive) : null;
    return { s: String((g.section && g.section.title) || '').split('\n')[0].trim().slice(0, 200) || null, d: String(l.description || '').trim().slice(0, 500), q, p, t: r2(t == null ? q * p : t), u: (l.unit && l.unit.id) || null };
  }));
}

const keyOf = (description) => fold(splitCode(description).description).slice(0, 200);

class InvoiceMaterials {
  constructor({ pool, client, ledger, budgetMs = 12000 }) { Object.assign(this, { pool, client, ledger, budgetMs }); this._units = null; }

  async _q(sql, p = []) { return (await this.pool.query(sql, p)).rows; }

  async _unitNames() {
    if (this._units && Date.now() - this._units.at < 6 * 3600000) return this._units.map;
    let map = new Map();
    try { map = new Map((((await this.client.call('unitsOfMeasure.list', {})) || {}).data || []).map((u) => [u.id, u.name])); } catch (e) { /* eenheid is een extraatje */ }
    this._units = { at: Date.now(), map }; return map;
  }

  /** Eén factuur lezen en bewaren. false = bestaat niet meer. */
  async _read(id) {
    try {
      const d = ((await this.client.call('invoices.info', { id })) || {}).data; if (!d) return false;
      await this.pool.query('UPDATE tl_invoices SET lines = $2, lines_at = now() WHERE id = $1', [id, JSON.stringify(compactLines(d.grouped_lines))]); return true;
    } catch (e) { if (e.status === 404) return false; throw e; }
  }

  /** Alle id's waaronder deze klanten gekend zijn (contact en bedrijf op dezelfde deal). */
  async _ids(list) {
    return [...new Set([...list, ...(await this._q('SELECT DISTINCT customer_id, customer_tl_id FROM deals WHERE customer_id = ANY($1) OR customer_tl_id = ANY($1)', [list])).flatMap((r) => [r.customer_id, r.customer_tl_id])].filter(Boolean))];
  }

  /** Klanten die samen horen met deze klant, deze klant zelf inbegrepen; leeg = geen koppeling. */
  async _group(customerId) {
    const ids = await this._ids([customerId]);
    return (await this._q('SELECT customer_id AS id, name FROM customer_groups WHERE group_key IN (SELECT group_key FROM customer_groups WHERE customer_id = ANY($1)) ORDER BY created_at, customer_id', [ids])).map((g) => ({ ...g, self: ids.includes(g.id) }));
  }

  /** Twee klanten samennemen (bestaande groepen vloeien samen). Enkel in de cockpit. */
  async join({ a, b } = {}, user = null) {
    await this.ledger._assertEdit(user); const ok = (x) => x && ID_RE.test(String(x.id || '')) && String(x.name || '').trim();
    if (!ok(a) || !ok(b)) throw fail(400, 'Kies een klant.'); if ((await this._ids([a.id])).includes(b.id)) throw fail(400, 'Dat is dezelfde klant.');
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const had = new Map(); for (const x of [a, b]) had.set(x.id, ((await c.query('SELECT group_key FROM customer_groups WHERE customer_id = ANY($1) LIMIT 1', [await this._ids([x.id])])).rows[0] || {}).group_key); // eslint-disable-line no-await-in-loop
      const key = had.get(a.id) || had.get(b.id) || a.id;
      if (had.get(b.id) && had.get(b.id) !== key) await c.query('UPDATE customer_groups SET group_key = $1 WHERE group_key = $2', [key, had.get(b.id)]);
      for (const x of [a, b]) if (!had.get(x.id)) await c.query('INSERT INTO customer_groups (customer_id, group_key, name, author) VALUES ($1,$2,$3,$4) ON CONFLICT (customer_id) DO NOTHING', [x.id, key, String(x.name).trim().slice(0, 200), (user && user.name) || null]); // eslint-disable-line no-await-in-loop
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    return { ok: true };
  }

  /** Eén klant uit de groep halen; blijft er maar één over, dan vervalt de groep. */
  async leave({ id } = {}, user = null) {
    await this.ledger._assertEdit(user); if (!ID_RE.test(String(id || ''))) throw fail(400, 'Ongeldige klant.');
    const r = (await this._q('DELETE FROM customer_groups WHERE customer_id = $1 RETURNING group_key', [id]))[0];
    if (r) await this.pool.query('DELETE FROM customer_groups WHERE group_key = $1 AND (SELECT count(*) FROM customer_groups WHERE group_key = $1) < 2', [r.group_key]);
    return { ok: true };
  }

  async forCustomer(customerId, user = null) {
    if (!ID_RE.test(String(customerId || ''))) throw fail(400, 'Ongeldige klant.');
    const group = await this._group(customerId); const ids = await this._ids([customerId, ...group.map((g) => g.id)]);
    const load = () => this._q(`SELECT i.id, i.number, i.status, i.invoice_date::text AS date, i.excl::float8 AS excl, i.customer_name, i.web_url, i.lines, i.lines_at,
        COALESCE((SELECT sum(c.excl) FROM tl_invoices c WHERE c.kind = 'creditnota' AND c.invoice_ref = i.id), 0)::float8 AS credited
      FROM tl_invoices i WHERE i.kind = 'factuur' AND i.customer_id = ANY($1) ORDER BY (i.status = 'draft') DESC, i.invoice_date DESC NULLS LAST, i.number DESC`, [ids]);
    let rows = await load(); const start = Date.now(); const gone = new Set(); let error = null;
    const todo = rows.filter((r) => !r.lines || (r.status === 'draft' && Date.now() - new Date(r.lines_at || 0) > DRAFT_FRESH_MS)); let done = 0;
    for (const r of todo) {
      if (Date.now() - start > this.budgetMs) break;
      try { if (!(await this._read(r.id))) gone.add(r.id); done += 1; } catch (e) { error = e.message; break; } // eslint-disable-line no-await-in-loop
    }
    if (done) rows = await load();
    rows = rows.filter((r) => !gone.has(r.id));
    const [{ homes, choices }, kinds, units, canEdit] = await Promise.all([this._homes(ids), this._q('SELECT key, material FROM material_line_kinds'), this._unitNames(), this.ledger.canEdit(user)]);
    const own = new Map(kinds.map((k) => [k.key, k.material]));
    const invoices = rows.filter((r) => r.lines).map((r) => ({
      id: r.id, number: r.number, draft: r.status === 'draft', date: r.date, excl: r.excl, customer: r.customer_name || null, url: r.web_url, project: homes.get(r.id) || null,
      credited: r.credited > 0 ? (r.credited >= r.excl - 0.01 ? 'volledig' : 'deels') : null,
      lines: r.lines.map((l) => { const x = splitCode(l.d); const key = keyOf(l.d); const kind = lineKind(x.description, l.q); const manual = own.has(key);
        return { section: l.s, code: x.code, description: x.description, quantity: l.q, unit: units.get(l.u) || null, price: l.p, total: l.t, kind, key, manual, material: !!Number(l.q) && (manual ? own.get(key) : kind === 'materiaal') }; }),
    }));
    return { customerId, group: group.length > 1 ? group : [], invoices, choices, canEdit, pending: rows.filter((r) => !r.lines).length, error, quoteOnly: invoices.filter((i) => i.lines.some((l) => l.kind === 'schijf') && !i.lines.some((l) => l.material)).length };
  }

  /**
   * Project van elke factuur, zoals in het Facturatieoverzicht (koppeling in Teamleader, door de cockpit gemaakt, herkend, of
   * zelf gekozen: dat laatste staat enkel in de cockpit), en de werken van deze klant om uit te kiezen.
   */
  async _homes(ids) {
    const homes = new Map(); const choices = [];
    for (const c of (await this.ledger._build()).customers) {
      const mine = ids.includes(c.customerId);
      for (const w of c.items) {
        if (!w.loose) for (const l of w.lines) if (l.key && l.key.startsWith('i:')) homes.set(l.key.slice(2), { key: w.key, id: w.projectId || null, title: w.title || 'Project' });
        if (mine && !w.loose) choices.push({ key: w.key, title: w.title || 'Project', customer: c.customer, closed: !!w.closed, date: w.ok || w.date || null });
      }
    }
    return { homes, choices: choices.reverse() };
  }

  /** Verbetering per omschrijving: wel of geen materiaal, geldt voor alle klanten. null = terug automatisch. */
  async setKind({ key, material } = {}, author = null) {
    const k = String(key || ''); if (!k || k.length > 200 || k !== fold(k)) throw fail(400, 'Ongeldige lijn.');
    if (material === null) await this.pool.query('DELETE FROM material_line_kinds WHERE key = $1', [k]);
    else if (typeof material === 'boolean') await this.pool.query('INSERT INTO material_line_kinds (key, material, author) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET material = EXCLUDED.material, author = EXCLUDED.author, updated_at = now()', [k, material, author]);
    else throw fail(400, 'Ongeldige keuze.');
    return { ok: true };
  }
}

module.exports = { InvoiceMaterials, lineKind, splitCode, compactLines, keyOf };
