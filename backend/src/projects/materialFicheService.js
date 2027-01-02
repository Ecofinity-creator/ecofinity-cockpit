/**
 * Materiaalfiche: A5 die op het geleverde materiaal in het magazijn hangt, zodat duidelijk is voor
 * welke klant het is. Wordt afgedrukt wanneer een project naar "Geleverd, wachten op OK" gaat en kan
 * daarna zo vaak als nodig opnieuw. Geen prijzen of materiaallijst.
 *
 * Gegevens: klant, gemeente, projecttype, bestelprioriteit, dealreferentie, uitvoeringsdatum (indien
 * gepland), QR-code naar het project in de app. Gemeente en dealreferentie komen uit Teamleader
 * (deals.info + contacts.info/companies.info) en worden onthouden.
 */
const { phaseByCode, COCKPIT_PHASES } = require('../phases/phaseModel');
const { pickAcceptedQuotation } = require('../billing/billingPlan');
const { assembliesOn, productOf } = require('../products/assemblyContent');

/** Platte tekst uit een (markdown-)omschrijving van Teamleader. */
const plain = (t) => String(t || '').replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
/** Geen materiaal: werkuren, verplaatsing, documentatie, onderhoud, premies, kortingen, ... */
const HOUR_UNIT = /^(u|uur|uren|h|hr|hrs|hour|hours|manuur|manuren|werkuur|werkuren)\.?$/i;
const NOT_MATERIAL = /\b(werk|werken|werkuren?|arbeid(sloon)?|uurloon|manuren?|werkdagen?|plaatsing|plaatsingskost(en)?|montage|montagekost(en)?|installatiekost(en)?|installatie(werk(en)?)?\b(?!s?materiaal)|indienststelling|in\s+dienst\s+stelling|opstart|inregeling|verplaatsing(skost(en)?)?|transport(kost(en)?)?|km-?vergoeding|kilometers?|keuring|documentatie|onderhoud|administratie|dossierkost(en)?|premie|korting|subsidie|studie|ontwerp|advies|demontage|afvoer|stortkost(en)?)\b/i;
/** Offertesecties die enkel werk bevatten ("Werk", "Arbeid", "Plaatsing", "Werkuren", ...). */
const WORK_SECTION = /^(werk|werken|werkuren|arbeid|arbeidsloon|plaatsing|montage|installatie(werk(en)?)?|uitvoering|uren)$/i;
const NOTE_SECTION = /^opmerking(en)?$/i;
const purchaseOf = (l) => (l && l.purchase_price && l.purchase_price.amount != null ? Number(l.purchase_price.amount) : null);
/**
 * Hoort deze offertelijn bij het materiaal?
 *  - nooit: uren als eenheid, of werk/kosten in de omschrijving (plaatsing, montage, verplaatsing, ...);
 *  - strict (de offerte heeft aankoopprijzen): enkel lijnen MET een aankoopprijs — arbeid heeft er geen,
 *    zo glipt er geen werk door dat anders omschreven is ("Aansluiten binnenunit", "Leidingen leggen");
 *  - niet strict (oude offerte zonder aankoopprijzen): alles behalve wat hierboven uitgesloten is.
 */
function isMaterial(l, strict = false) {
  const unit = l.unit && l.unit.name ? String(l.unit.name).trim() : '';
  if (HOUR_UNIT.test(unit)) return false;
  if (NOT_MATERIAL.test(`${plain(l.description)}`)) return false;
  const purchase = purchaseOf(l);
  if (purchase && purchase > 0) return true;
  return !strict;
}
/** Wat moet er mee naar de werf: enkel materiaal van de aanvaarde offerte, ZONDER prijzen en zonder werk (pure functie, getest). */
/** assemblies: inhoud van samengestelde artikelen; hun onderdelen staan bij de lijn en opgeteld in een laatste blok. */
function workLines(quotation, assemblies = new Map()) {
  if (!quotation) return null;
  const all = (quotation.grouped_lines || []).flatMap((g) => g.line_items || []);
  const strict = all.some((l) => !assemblies.has(productOf(l)) && (purchaseOf(l) || 0) > 0); // een samenstelling heeft er altijd een
  const groups = []; const parts = new Map(); const nr = (n) => String(Math.round(n * 1000) / 1000).replace('.', ',');
  const isSet = (l) => assemblies.has(productOf(l)) && Number(l.quantity) > 0;
  const partsOf = (l) => { const q = Number(l.quantity); return assemblies.get(productOf(l)).items.map((i) => { const k = `${i.code || ''}|${i.name}|${i.unit || ''}`; const n = q * Number(i.quantity); const p = parts.get(k) || { quantity: 0, unit: i.unit || null, description: String(i.name).slice(0, 300), details: null }; p.quantity = Math.round((p.quantity + n) * 1000) / 1000; parts.set(k, p); return `${nr(n)} ${i.unit || 'x'} ${i.name}`; }); };
  for (const g of quotation.grouped_lines || []) {
    const work = WORK_SECTION.test(String((g.section && g.section.title) || '').trim()); if (work && !(g.line_items || []).some(isSet)) continue; // hele sectie "Werk", "Arbeid", ...
    const notes = NOTE_SECTION.test(String((g.section && g.section.title) || '').trim());
    // opmerkingen (bv. "equalizer aan de P1-poort") blijven: nuttig op de werf, geen werk of prijzen
    const items = (g.line_items || []).filter((l) => isSet(l) || (!work && (notes || /^\s*opmerking/i.test(plain(l.description)) || isMaterial(l, strict)))).map((l) => ({
      quantity: l.quantity == null ? null : Number(l.quantity),
      unit: l.unit && l.unit.name ? String(l.unit.name) : null,
      description: plain(l.description).slice(0, 300),
      details: (isSet(l) ? `Onderdelen voor ${nr(Number(l.quantity))} x:\n${partsOf(l).join('\n')}` : plain(l.extended_description)).slice(0, 1500) || null,
    })).filter((l) => l.description);
    if (items.length) groups.push({ section: g.section && g.section.title ? String(g.section.title) : null, items });
  }
  if (parts.size) groups.push({ section: 'Onderdelen voor de samengestelde artikelen (totaal)', items: [...parts.values()] });
  return { quotation: quotation.name || null, groups };
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const dstr = (d) => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));

/** Gemeente uit een Teamleader-contact/bedrijf (primair adres eerst; pure functie, getest). */
function cityOf(c) {
  if (!c) return null;
  const list = [...(c.addresses || [])];
  if (c.primary_address) list.unshift({ type: 'primary', address: c.primary_address });
  const pick = list.find((a) => a && a.type === 'primary' && a.address) || list.find((a) => a && a.address);
  const a = pick && pick.address;
  return a && a.city ? String(a.city).trim() : null;
}

/** App-link voor de QR-code; enkel naar een adres van de eigen hosting dat op /app/ eindigt. */
function appLink(appBase, projectId, allowedOrigins) {
  let u;
  try { u = new URL(String(appBase || '')); } catch (e) { throw fail(400, 'Ongeldig app-adres.'); }
  if (!allowedOrigins.includes(u.origin) || !/\/app\/$/.test(u.pathname)) throw fail(400, 'Dit adres hoort niet bij de cockpit.');
  return `${u.origin}${u.pathname}#/project/${encodeURIComponent(projectId)}`;
}

class MaterialFicheService {
  constructor({ pool, client, qrcode, allowedOrigins = [], documents = null }) {
    this.pool = pool; this.client = client; this.qrcode = qrcode; this.allowedOrigins = allowedOrigins; this.documents = documents;
    this._tl = new Map(); // deal-id -> { ref, city, at }
  }

  async _tlInfo(dealId, custType, custId) {
    const c = this._tl.get(dealId);
    if (c && Date.now() - c.at < 6 * 3600 * 1000) return c;
    let ref = null; let city = null; let lines = null;
    if (this.client) {
      try {
        const d = (await this.client.call('deals.info', { id: dealId })).data || {};
        ref = d.reference || null;
        const qs = [];
        for (const q of d.quotations || []) {
          // eslint-disable-next-line no-await-in-loop
          try { qs.push((await this.client.call('quotations.info', { id: q.id })).data); } catch (e) { console.warn('[materiaalfiche] offerte:', e.message); }
        }
        const accepted = pickAcceptedQuotation(qs); lines = workLines(accepted, await assembliesOn(this.pool, accepted));
        const lead = (d.lead && d.lead.customer) || null;
        if (lead) { custType = lead.type; custId = lead.id; }
      } catch (e) { console.warn('[materiaalfiche] deal:', e.message); }
      if (custId && ['contact', 'company'].includes(custType)) {
        try { city = cityOf((await this.client.call(`${custType === 'company' ? 'companies' : 'contacts'}.info`, { id: custId })).data); } catch (e) { console.warn('[materiaalfiche] klant:', e.message); }
      }
    }
    const out = { ref, city, lines, at: Date.now() };
    this._tl.set(dealId, out);
    return out;
  }

  /** Gegevens voor de fiche (en de projectpagina in de app). */
  async get(projectId, { appBase = null, lines = false, docs = false } = {}) {
    const id = String(projectId || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldig project.');
    const r = await this.pool.query(`SELECT p.project_id, p.project_title, p.current_phase_code, p.cockpit_phase_code, p.closed,
        d.deal_id, d.customer, d.title AS deal_title, d.priority_rank, d.customer_tl_id,
        i.install_date, i.start_time, i.end_time
      FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN project_installations i ON i.project_id = p.project_id
      WHERE p.project_id = $1`, [id]);
    const row = r.rows[0];
    if (!row) throw fail(404, 'Project niet gevonden.');
    const tl = await this._tlInfo(row.deal_id, null, row.customer_tl_id);
    const cp = row.cockpit_phase_code && COCKPIT_PHASES[row.cockpit_phase_code];
    const phaseCode = cp && row.current_phase_code === cp.base ? row.cockpit_phase_code : row.current_phase_code;
    const ph = cp && phaseCode === row.cockpit_phase_code ? cp : phaseByCode(phaseCode);
    const prints = await this.pool.query('SELECT count(*)::int AS n, max(printed_at) AS last FROM material_fiche_prints WHERE project_id = $1', [id]).catch(() => ({ rows: [{ n: 0, last: null }] }));
    const out = {
      projectId: row.project_id, dealId: row.deal_id,
      customer: row.customer || 'Onbekende klant', city: tl.city,
      type: row.project_title || row.deal_title || null,
      priority: row.priority_rank, dealRef: tl.ref,
      phaseCode: phaseCode || null, phase: ph ? ph.label : null, closed: !!row.closed,
      installDate: dstr(row.install_date), installStart: row.start_time ? String(row.start_time).slice(0, 5) : null,
      prints: { count: prints.rows[0].n || 0, last: prints.rows[0].last || null },
    };
    out.stock = await this.stockFor(row.project_id); // wat er voor deze klant in het magazijn klaarligt (module Voorraad)
    if (lines) out.work = tl.lines; // wat moet er mee naar de werf (zonder prijzen)
    if (docs) out.docs = await this.werfDocs(row.project_id).catch((e) => ({ error: e.message, folders: [] }));
    if (appBase && this.qrcode) {
      out.link = appLink(appBase, row.project_id, this.allowedOrigins);
      out.qr = await this.qrcode.toString(out.link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
    }
    return out;
  }

  /** Toegewezen voorraad (nog niet verbruikt), per artikel; leeg als de module Voorraad niet gebruikt wordt. */
  async stockFor(projectId) {
    try {
      const r = await this.pool.query(`
        SELECT m.name, sum(sa.quantity) AS quantity, bool_and(sp.status = 'binnen') AS in_stock
          FROM stock_allocations sa JOIN stock_purchases sp ON sp.id = sa.purchase_id JOIN material_items m ON m.id = sp.material_item_id
         WHERE sa.project_id = $1 GROUP BY m.name ORDER BY m.name`, [projectId]);
      return (r.rows || []).map((x) => ({ name: x.name, quantity: Number(x.quantity), inStock: !!x.in_stock }));
    } catch (e) { return []; }
  }

  /** Werfmappen van het dossier: technisch van het project, algemene plannen en foto's van de klant, met één niveau submappen (geen offertes). */
  async _werfFolders(projectId) {
    if (!this.documents || !this.documents.configured) return null;
    const known = (await this.pool.query('SELECT folder_id FROM document_folders WHERE project_id = $1', [projectId])).rows[0];
    if (!known) return null; // nog geen dossier: niets aanmaken bij een scan
    const { driveId } = await this.documents.drive();
    const g = this.documents.graph; const OK = /technisch|plannen|foto/i;
    const dirs = async (id) => ((await g.request('GET', `/drives/${driveId}/items/${id}/children?$select=id,name,folder&$top=100`)).value || []).filter((k) => k.folder);
    const project = await g.request('GET', `/drives/${driveId}/items/${known.folder_id}?$select=id,parentReference`);
    const own = (await dirs(known.folder_id)).filter((k) => OK.test(k.name));
    const parent = project && project.parentReference && project.parentReference.id;
    const { shared = [] } = await this.documents.getSettings();
    const common = parent ? (await dirs(parent)).filter((k) => OK.test(k.name) && shared.includes(k.name)) : [];
    const folders = [];
    for (const f of [...own, ...common]) {
      folders.push(f);
      // eslint-disable-next-line no-await-in-loop
      if (!f.folder.childCount) continue; for (const s of (await dirs(f.id)).slice(0, 10)) folders.push({ ...s, name: `${f.name} / ${s.name}` }); // eslint-disable-line no-await-in-loop
    }
    // as-builtmap: enkel de datasheets die de cockpit er zelf in zette (er staan ook premieattesten met bedragen in)
    const sheets = (await this.pool.query('SELECT name, folder_id FROM project_datasheets WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] }))).rows || [];
    for (const id of [...new Set(sheets.map((x) => x.folder_id).filter(Boolean))]) folders.push({ id, name: 'Datasheets & handleidingen', only: new Set(sheets.filter((x) => x.folder_id === id).map((x) => x.name.toLowerCase())) });
    return { driveId, folders };
  }

  async werfDocs(projectId) {
    const w = await this._werfFolders(projectId);
    if (!w) return { folders: [] };
    const g = this.documents.graph;
    const out = [];
    for (const f of w.folders) {
      // eslint-disable-next-line no-await-in-loop
      const items = ((await g.request('GET', `/drives/${w.driveId}/items/${f.id}/children?$select=id,name,size,file,folder,lastModifiedDateTime&$top=200`).catch((e) => { if (f.only && e.status === 404) return {}; throw e; })) || {}).value || [];
      const files = items.filter((i) => i.file).map((i) => ({ id: i.id, name: i.name, size: i.size || 0, mimeType: i.file.mimeType || null, modifiedAt: i.lastModifiedDateTime || null }))
        .filter((i) => !f.only || f.only.has(i.name.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
      out.push({ name: f.name, files });
    }
    return { folders: out };
  }

  /** Downloadlink voor een bestand uit een werfmap van dit project (anders 403). */
  async werfDocUrl(projectId, itemId) {
    if (!/^[A-Za-z0-9!_-]{5,100}$/.test(String(itemId || ''))) throw fail(400, 'Ongeldig bestand.');
    const w = await this._werfFolders(String(projectId || ''));
    if (!w) throw fail(404, 'Geen dossier voor dit project.');
    const r = await this.documents.graph.request('GET', `/drives/${w.driveId}/items/${itemId}?$select=id,name,parentReference,file,@microsoft.graph.downloadUrl`);
    if (!r.file || !w.folders.some((f) => r.parentReference && r.parentReference.id === f.id && (!f.only || f.only.has(String(r.name).toLowerCase())))) throw fail(403, 'Dit bestand hoort niet bij de werfdocumenten van dit project.');
    return { url: await this.documents.graph.downloadUrl(w.driveId, itemId, r), name: r.name };
  }

  async logPrint(projectId, author) {
    const id = String(projectId || '');
    if (!ID_RE.test(id)) throw fail(400, 'Ongeldig project.');
    await this.pool.query('INSERT INTO material_fiche_prints (project_id, printed_by) VALUES ($1, $2)', [id, author ? String(author).slice(0, 80) : null]);
    console.log(`[materiaalfiche] ${id} afgedrukt (${author || 'onbekend'})`);
    return { ok: true };
  }
}

module.exports = { MaterialFicheService, cityOf, appLink, workLines, isMaterial };
