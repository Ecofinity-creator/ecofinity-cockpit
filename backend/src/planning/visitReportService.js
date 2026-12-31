/**
 * Bezoeksverslagen bij afspraken van soort "bezoek" + soort afspraak instellen + ontbrekende verslagen.
 *
 * - Sjablonen per doel (plaatsbezoek, opvolging offerte, technisch nazicht, algemeen) staan in
 *   settings ('visit_report_templates'); standaard = DEFAULT_TEMPLATES. Een verslag bewaart de
 *   vragen zoals ze toen gesteld werden (fields), zodat latere wijzigingen oude verslagen niet raken.
 * - Bewaren -> notitie op de deal in Teamleader. Opvolging van een open offerte telt ook mee als
 *   offerte-opvolging (QuoteVisitService.register: notitie + scorebord + eventuele nieuwe opvolgdatum).
 * - 's Avonds (18–21 u) een herinnering aan wie vandaag een bezoek of werk had zonder verslag/werkbon;
 *   blijft het ontbreken, dan elke week opnieuw (tot vier weken).
 */
const PDFDocument = require('pdfkit');
const Sig = require('../mail/mailSignature');
const { decoratePages } = require('../safety/lmraService');
const { technicianNames } = require('../workorders/workOrderService');
const { reminderStage, REMIND_CC_DAYS, REMIND_MAX_DAYS, FEATURE_START, VISIT_TYPES, TYPE_LABEL, MISSING_LOOKBACK_DAYS, annotateEvents, requirements, reportMissing } = require('./visitTypes');

const SETTINGS_KEY = 'visit_report_templates';
const TZ = 'Europe/Brussels';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FIELD_TYPES = ['text', 'textarea', 'choice', 'date', 'yesno'];
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const FMT_LONG = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' });
const FMT_DT = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const FMT_HM = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const ref = (id) => `BV-${String(id).padStart(4, '0')}`;
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dstr = (d) => (d instanceof Date ? FMT_DAY.format(d) : String(d || '').slice(0, 10));
const escHtml = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const canManage = (user) => !user || ['admin', 'supervisor'].includes(user.role);

const f = (id, label, type, extra = {}) => ({ id, label, type, required: false, options: [], ...extra });
const SUMMARY = (label = 'Samenvatting van het bezoek') => f('samenvatting', label, 'textarea', { required: true });
const DEFAULT_TEMPLATES = {
  version: 1,
  templates: [
    { key: 'plaatsbezoek', label: 'Plaatsbezoek (voor offerte)', fields: [
      f('aanwezig', 'Aanwezig bij de klant', 'text'),
      f('installatie', 'Gewenste installatie', 'choice', { options: ['Warmtepomp', 'Zonnepanelen', 'Thuisbatterij', 'Laadpunt', 'Airco', 'Combinatie', 'Andere'], required: true }),
      f('situatie', 'Huidige situatie (verwarming, verbruik, woning)', 'textarea'),
      f('plaats', 'Plaats toestellen / panelen', 'textarea'),
      f('elektriciteit', 'Elektrische installatie / verdeelbord', 'textarea'),
      f('toegang', 'Toegang en werfomstandigheden', 'textarea'),
      SUMMARY('Afspraken met de klant'),
      f('volgende', 'Volgende stap', 'choice', { options: ['Offerte maken', 'Extra info nodig', 'Klant denkt na', 'Geen interesse'], required: true }),
    ] },
    { key: 'opvolging', label: 'Opvolging offerte', fields: [
      f('reactie', 'Reactie van de klant', 'choice', { options: ['Positief', 'Twijfelt', 'Wil een aanpassing', 'Niet geïnteresseerd'], required: true }),
      f('vragen', 'Vragen of bezwaren', 'textarea'),
      SUMMARY('Wat werd er besproken en afgesproken?'),
      f('volgende', 'Volgende stap', 'choice', { options: ['Klant bestelt', 'Offerte aanpassen', 'Opnieuw contact opnemen', 'Afsluiten als verloren'], required: true }),
      f('opvolgdatum', 'Nieuwe opvolgdatum', 'date'),
    ] },
    { key: 'nazicht', label: 'Technisch nazicht', fields: [
      f('toestel', 'Toestel / installatie', 'text', { required: true }),
      f('toestand', 'Vastgestelde toestand', 'textarea', { required: true }),
      f('metingen', 'Metingen en instellingen', 'textarea'),
      SUMMARY('Advies aan de klant'),
      f('actie', 'Actie nodig', 'choice', { options: ['Geen', 'Interventie inplannen', 'Offerte maken', 'Opvolgen'], required: true }),
    ] },
    { key: 'algemeen', label: 'Algemeen bezoek', fields: [
      f('doel', 'Doel van het bezoek', 'text'),
      SUMMARY('Verslag'),
      f('afspraken', 'Afspraken / volgende stap', 'textarea'),
    ] },
  ],
};

/** Sjablonen uit Instellingen nakijken (pure functie, getest). */
function cleanTemplates(b) {
  const list = Array.isArray(b && b.templates) ? b.templates : [];
  if (!list.length) throw fail(400, 'Minstens één sjabloon nodig.');
  const keys = new Set();
  const templates = list.slice(0, 20).map((t, i) => {
    const label = text(t.label, 80);
    if (!label) throw fail(400, `Sjabloon ${i + 1} heeft geen naam.`);
    let key = text(t.key, 30) || label.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    if (!/^[a-z0-9-]{1,30}$/.test(key)) throw fail(400, `Ongeldige code bij sjabloon "${label}".`);
    if (keys.has(key)) throw fail(400, `Dubbele sjablooncode: ${key}.`);
    keys.add(key);
    const ids = new Set();
    const fields = (Array.isArray(t.fields) ? t.fields : []).slice(0, 30).map((x, j) => {
      const fl = text(x.label, 120);
      if (!fl) throw fail(400, `"${label}": vraag ${j + 1} heeft geen tekst.`);
      const type = FIELD_TYPES.includes(x.type) ? x.type : 'text';
      let id = text(x.id, 30) || fl.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || `v${j + 1}`;
      while (ids.has(id)) id = `${id.slice(0, 27)}_${j + 1}`;
      ids.add(id);
      const options = type === 'choice' ? [...new Set((Array.isArray(x.options) ? x.options : []).map((o) => text(o, 60)).filter(Boolean))].slice(0, 15) : [];
      if (type === 'choice' && options.length < 2) throw fail(400, `"${label}" – "${fl}": geef minstens twee keuzes.`);
      return { id, label: fl, type, required: !!x.required, options };
    });
    if (!fields.length) throw fail(400, `Sjabloon "${label}" heeft geen vragen.`);
    if (!fields.some((x) => x.type === 'textarea' || x.type === 'text')) throw fail(400, `Sjabloon "${label}" heeft minstens één tekstvak nodig.`);
    return { key, label, fields };
  });
  return { templates };
}

/** Welk sjabloon past standaard bij deze afspraak? (pure functie, getest) */
function suggestTemplate(ev, { dealWon = null, keys = [] } = {}) {
  const has = (k) => keys.includes(k);
  const t = String((ev && ev.title) || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let k = null;
  if (/plaatsbezoek|opmeting|adviesgesprek|kennismaking/.test(t)) k = 'plaatsbezoek';
  else if (/opvolg|offerte/.test(t)) k = 'opvolging';
  else if (/nazicht|controle|storing|probleem/.test(t)) k = 'nazicht';
  else if (ev && ev.dealId && dealWon === false) k = 'opvolging';
  else if (ev && ev.dealId && dealWon === true) k = 'nazicht';
  else if (ev && ev.customer && !ev.dealId) k = 'plaatsbezoek';
  if (k && has(k)) return k;
  return has('algemeen') ? 'algemeen' : keys[0] || null;
}

/** Antwoorden nakijken tegen het sjabloon -> momentopname + samenvatting (pure functie, getest). */
function cleanAnswers(template, values) {
  const v = values || {};
  const fields = template.fields.map((x) => {
    let value = v[x.id];
    if (x.type === 'yesno') value = value === 'ja' || value === true ? 'ja' : value === 'nee' || value === false ? 'nee' : null;
    else if (x.type === 'date') value = DATE_RE.test(String(value || '')) ? String(value) : null;
    else if (x.type === 'choice') value = x.options.includes(value) ? value : null;
    else value = text(value, x.type === 'textarea' ? 4000 : 300);
    if (x.required && !value) throw fail(400, `Vul in: ${x.label}.`);
    return { id: x.id, label: x.label, type: x.type, value };
  });
  if (!fields.some((x) => x.value)) throw fail(400, 'Het verslag is leeg.');
  const sum = fields.find((x) => x.id === 'samenvatting' && x.value) || fields.find((x) => x.type === 'textarea' && x.value) || fields.find((x) => x.value);
  return { fields, summary: String(sum.value).slice(0, 4000) };
}

/** Leesbare tekst van een verslag (voor de Teamleader-notitie en de mail). */
function reportText(fields) {
  const fmt = (x) => (x.type === 'date' && x.value ? x.value.split('-').reverse().join('/') : x.value);
  return fields.filter((x) => x.value).map((x) => (x.type === 'textarea' ? `${x.label}:\n${fmt(x)}` : `${x.label}: ${fmt(x)}`)).join('\n');
}

function toView(r) {
  return {
    id: Number(r.id), ref: ref(r.id), eventId: r.event_id, templateKey: r.template_key, templateLabel: r.template_label,
    fields: Array.isArray(r.fields) ? r.fields : [], summary: r.summary || '',
    date: dstr(r.work_date), start: r.start_time || null, end: r.end_time || null, title: r.title || null,
    customer: r.customer_name || null, dealId: r.deal_id || null, projectId: r.project_id || null, technicians: r.technicians || null,
    createdBy: r.created_by || null, createdAt: r.created_at, updatedBy: r.updated_by || null, updatedAt: r.updated_at,
    noteAt: r.note_at || null, noteError: r.note_error || null, followUpAt: r.followup_at || null,
    photos: r.photo_count != null ? Number(r.photo_count) : undefined,
  };
}

const SELECT = `SELECT v.*, (SELECT count(*) FROM photos f WHERE f.kind = 'bezoek' AND f.entity_id = v.id) AS photo_count FROM visit_reports v`;

class VisitReportService {
  /**
   * workOrders: WorkOrderService (afspraak ophalen + teamleden), getAgenda: () => AgendaService,
   * notes: { addDealNote }, quoteVisits: QuoteVisitService, mailService, appUrl
   */
  constructor({ pool, workOrders, getAgenda = () => null, notes = null, quoteVisits = null, mailService = null, appUrl = null, ccEmail = null }) {
    this.ccEmail = ccEmail ? String(ccEmail).toLowerCase() : null; // in cc bij de tweede herinnering
    this.pool = pool;
    this.workOrders = workOrders;
    this.getAgenda = getAgenda;
    this.notes = notes;
    this.quoteVisits = quoteVisits;
    this.mailService = mailService;
    this.appUrl = appUrl || 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/';
  }

  async _q(sql, params) { return this.pool.query(sql, params); }

  // ---------- sjablonen ----------
  async templates() {
    const r = await this._q('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = r.rows[0] && r.rows[0].value;
    return v && Array.isArray(v.templates) && v.templates.length ? v : DEFAULT_TEMPLATES;
  }

  async saveTemplates(body, user) {
    if (!canManage(user)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    const cur = await this.templates();
    const next = { ...cleanTemplates(body), version: (Number(cur.version) || 1) + 1, savedAt: new Date().toISOString(), savedBy: (user && user.name) || null };
    await this._q('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    return next;
  }

  async resetTemplates(user) {
    if (!canManage(user)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    await this._q('DELETE FROM settings WHERE key = $1', [SETTINGS_KEY]);
    return DEFAULT_TEMPLATES;
  }

  // ---------- afspraak ----------
  async _guard(eventId, user) {
    const a = this.getAgenda();
    if (a && a.assertVisible) await a.assertVisible(String(eventId || ''), user);
  }

  /** Afspraak + soort (automatisch of gekozen) + verslag. */
  async _annotated(eventId) {
    const item = await this.workOrders._event(eventId);
    const wo = await this._q('SELECT 1 FROM work_orders WHERE event_id = $1 LIMIT 1', [item.id]).catch(() => ({ rows: [] }));
    item.workOrder = !!wo.rows.length;
    const a = this.getAgenda();
    let activityTypes = [];
    if (a && a.lookups) { try { ({ activityTypes } = await a.lookups()); } catch (e) { /* zonder namen */ } }
    await annotateEvents((sql, p) => this._q(sql, p), [item], { activityTypes });
    return item;
  }

  async _dealWon(dealId) {
    if (!dealId) return null;
    const r = await this._q('SELECT 1 FROM deals WHERE deal_id = $1', [dealId]).catch(() => ({ rows: [] }));
    return !!r.rows.length;
  }

  /** Soort van de afspraak kiezen (null = terug naar automatisch). Iedereen mag dit (bv. "Toch gewerkt"). */
  async setType(eventId, type, user) {
    await this._guard(eventId, user);
    const id = String(eventId || '');
    if (!/^(L\d{1,9}|[A-Za-z0-9-]{8,64})$/.test(id)) throw fail(400, 'Ongeldige afspraak.');
    if (type == null || type === '' || type === 'auto') await this._q('DELETE FROM agenda_event_types WHERE event_id = $1', [id]);
    else {
      if (!VISIT_TYPES.includes(type)) throw fail(400, 'Kies bezoek, werk of taak.');
      await this._q(`INSERT INTO agenda_event_types (event_id, visit_type, set_by) VALUES ($1,$2,$3)
        ON CONFLICT (event_id) DO UPDATE SET visit_type = EXCLUDED.visit_type, set_by = EXCLUDED.set_by, set_at = now()`, [id, type, (user && user.name) || null]);
    }
    const a = this.getAgenda();
    if (a && a.invalidate) a.invalidate();
    console.log(`[verslagen] soort ${id} -> ${type || 'automatisch'} (${(user && user.name) || 'onbekend'})`);
    const item = await this._annotated(id);
    return { ok: true, visitType: item.visitType, visitTypeSource: item.visitTypeSource, visitTypeReason: item.visitTypeReason };
  }

  /** Taak klaar zetten of terug openzetten. Enkel in de cockpit/app: Teamleader heeft hiervoor geen API op afspraken. */
  async setDone(eventId, done, user) {
    await this._guard(eventId, user);
    if (typeof done !== 'boolean') throw fail(400, 'Kies klaar of niet klaar.');
    const item = await this._annotated(eventId);
    if (item.visitType !== 'taak') throw fail(409, `Enkel een taak kan je klaar zetten. Bij ${item.visitType === 'werk' ? 'werk hoort een werkbon' : 'een bezoek hoort een bezoeksverslag'}.`);
    const by = (user && user.name) || null;
    await this._q(`INSERT INTO agenda_event_done (event_id, done, set_by) VALUES ($1,$2,$3)
      ON CONFLICT (event_id) DO UPDATE SET done = EXCLUDED.done, set_by = EXCLUDED.set_by, set_at = now()`, [String(item.id), done, by]);
    console.log(`[planning] taak ${item.id} -> ${done ? 'klaar' : 'open'} (${by || 'onbekend'})`);
    return { ok: true, done, doneBy: done ? by : null };
  }

  /** Afspraak + bestaand bezoeksverslag + sjablonen (voor de app en de cockpit). */
  async forEvent(eventId, user = null) {
    await this._guard(eventId, user);
    const item = await this._annotated(eventId);
    if (item.visitType === 'taak' && item.done == null) { const a = this.getAgenda(); item.done = !!(a && a.cachedDone && a.cachedDone(item.id)); }
    const people = await this.workOrders._people();
    const proj = await this.workOrders._projectFor(item.dealId);
    const r = await this._q(`${SELECT} WHERE v.event_id = $1`, [String(item.id)]);
    const tpl = await this.templates();
    const keys = tpl.templates.map((t) => t.key);
    return {
      event: {
        eventId: item.id, title: item.title, description: item.description || '', date: item.date, start: item.start, end: item.end,
        customer: item.customer ? item.customer.name : null, dealId: item.dealId || null,
        projectId: proj ? proj.project_id : null, projectTitle: proj ? proj.project_title : null,
        technicians: technicianNames(item.userIds, people),
        visitType: item.visitType, visitTypeSource: item.visitTypeSource, visitTypeReason: item.visitTypeReason,
        requirements: requirements(item.visitType), workOrder: !!item.workOrder,
        done: !!item.done, doneBy: item.doneBy || null,
      },
      report: r.rows[0] ? toView(r.rows[0]) : null,
      photoSetId: r.rows[0] ? null : await require('../photos/photoService').eventPhotoSetId((sql, p) => this._q(sql, p), item.id),
      templates: tpl.templates,
      suggestedTemplate: suggestTemplate(item, { dealWon: await this._dealWon(item.dealId), keys }),
    };
  }

  /** Bezoeksverslag bewaren (nieuw of aanvullen). */
  async save(eventId, body = {}, user = null) {
    await this._guard(eventId, user);
    const item = await this._annotated(eventId);
    if (item.visitType !== 'bezoek') throw fail(409, item.visitType === 'werk' ? 'Dit is een afspraak van soort Werk: maak een werkbon.' : 'Bij een taak hoort geen verslag. Wijzig eerst de soort naar Bezoek.');
    const tpl = await this.templates();
    const template = tpl.templates.find((t) => t.key === body.templateKey);
    if (!template) throw fail(400, 'Kies een soort verslag.');
    const { fields, summary } = cleanAnswers(template, body.values);
    const who = (user && user.name) || text(body.author, 80);
    const people = await this.workOrders._people();
    const proj = await this.workOrders._projectFor(item.dealId);
    const prev = (await this._q('SELECT id, fields FROM visit_reports WHERE event_id = $1', [String(item.id)])).rows[0] || null;
    const r = await this._q(
      `INSERT INTO visit_reports (event_id, template_key, template_label, fields, summary, work_date, start_time, end_time, title,
         customer_name, customer_type, customer_id, deal_id, project_id, technicians, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)
       ON CONFLICT (event_id) DO UPDATE SET template_key = EXCLUDED.template_key, template_label = EXCLUDED.template_label,
         fields = EXCLUDED.fields, summary = EXCLUDED.summary, work_date = EXCLUDED.work_date, start_time = EXCLUDED.start_time,
         end_time = EXCLUDED.end_time, title = EXCLUDED.title, customer_name = EXCLUDED.customer_name, customer_type = EXCLUDED.customer_type,
         customer_id = EXCLUDED.customer_id, deal_id = EXCLUDED.deal_id, project_id = EXCLUDED.project_id, technicians = EXCLUDED.technicians,
         updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [String(item.id), template.key, template.label, JSON.stringify(fields), summary, item.date, item.start || null, item.end || null,
        String(item.title || '').slice(0, 200), item.customer ? item.customer.name : null, item.customer ? item.customer.type : null,
        item.customer ? item.customer.id : null, item.dealId || null, proj ? proj.project_id : null, technicianNames(item.userIds, people), who]);
    const row = r.rows[0];
    // foto's die in de app bij deze afspraak genomen werden, horen nu bij het verslag
    await require('../photos/photoService').attachEventPhotos((sql, p) => this._q(sql, p), item.id, 'bezoek', Number(row.id));
    const sig = (list) => JSON.stringify((list || []).map((x) => [x.id, x.label, x.value]));
    const changed = !prev || sig(prev.fields) !== sig(fields); // jsonb wijzigt de volgorde van de sleutels
    const a = this.getAgenda();
    if (a && a.invalidate) a.invalidate();
    console.log(`[verslagen] ${ref(row.id)} ${row.customer_name || ''} (${template.label}, ${who || 'onbekend'})`);
    let teamleader = null;
    if (changed) teamleader = await this._toTeamleader(row, { updated: !!prev, author: who, values: body.values || {} });
    return { ok: true, id: Number(row.id), ref: ref(row.id), created: !prev, teamleader };
  }

  /** Notitie op de deal; bij opvolging van een open offerte als offerte-opvolging registreren. */
  async _toTeamleader(row, { updated, author, values }) {
    if (!row.deal_id) return { skipped: 'geen deal gekoppeld' };
    const when = dstr(row.work_date).split('-').reverse().join('/');
    const body = reportText(row.fields || []);
    try {
      const open = (await this._dealWon(row.deal_id)) === false;
      if (open && row.template_key === 'opvolging' && this.quoteVisits) {
        const followDate = DATE_RE.test(String(values.opvolgdatum || '')) ? String(values.opvolgdatum) : null;
        const res = await this.quoteVisits.register(row.event_id, { dealIds: [row.deal_id], date: dstr(row.work_date), content: `${updated ? '(aangepast) ' : ''}${row.template_label}\n${body}`.slice(0, 4000), followDate }, author);
        if (!res.ok) throw new Error((res.errors[0] && res.errors[0].error) || 'registreren mislukt');
        await this._q('UPDATE visit_reports SET note_at = now(), followup_at = now(), note_error = NULL WHERE id = $1', [row.id]);
        return { ok: true, followUp: true };
      }
      if (!this.notes) return { skipped: 'Teamleader niet gekoppeld' };
      const note = `🗣 Bezoeksverslag ${ref(row.id)}${updated ? ' (aangepast)' : ''} – ${row.template_label} – ${when}\n`
        + `Door: ${row.technicians || row.created_by || '-'}\n\n${body}`;
      await this.notes.addDealNote(row.deal_id, note.slice(0, 5000));
      await this._q('UPDATE visit_reports SET note_at = now(), note_error = NULL WHERE id = $1', [row.id]);
      return { ok: true };
    } catch (e) {
      console.warn(`[verslagen] ${ref(row.id)} naar Teamleader mislukt:`, e.message);
      await this._q('UPDATE visit_reports SET note_error = $2 WHERE id = $1', [row.id, String(e.message).slice(0, 500)]).catch(() => {});
      return { ok: false, error: e.message };
    }
  }

  async retry(id, user) {
    if (!canManage(user)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    const row = await this._row(id);
    return this._toTeamleader(row, { updated: !!row.note_at, author: user && user.name, values: Object.fromEntries((row.fields || []).map((x) => [x.id, x.value])) });
  }

  async _row(id) {
    const n = parseInt(id, 10);
    if (!(n > 0)) throw fail(400, 'Ongeldig verslag.');
    const r = await this._q(`${SELECT} WHERE v.id = $1`, [n]);
    if (!r.rows[0]) throw fail(404, 'Verslag niet gevonden.');
    return r.rows[0];
  }

  async get(id) { return toView(await this._row(id)); }

  async list(q = {}) {
    const where = []; const p = [];
    if (DATE_RE.test(String(q.from || ''))) { p.push(q.from); where.push(`v.work_date >= $${p.length}`); }
    if (DATE_RE.test(String(q.to || ''))) { p.push(q.to); where.push(`v.work_date <= $${p.length}`); }
    const s = String(q.q || '').replace(/[%_]/g, '').trim().slice(0, 80);
    if (s) { p.push(`%${s}%`); where.push(`(v.customer_name ILIKE $${p.length} OR v.summary ILIKE $${p.length} OR v.title ILIKE $${p.length} OR v.technicians ILIKE $${p.length})`); }
    p.push(Math.min(Math.max(parseInt(q.limit, 10) || 200, 1), 1000));
    const r = await this._q(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY v.work_date DESC, v.created_at DESC LIMIT $${p.length}`, p);
    return r.rows.map(toView);
  }

  async remove(id, user) {
    if (!canManage(user)) throw fail(403, 'Enkel voor supervisors en beheerders.');
    const row = await this._row(id);
    await this._q('DELETE FROM visit_reports WHERE id = $1', [row.id]);
    const a = this.getAgenda();
    if (a && a.invalidate) a.invalidate();
    return { ok: true };
  }

  async pdf(id) {
    const row = await this._row(id);
    let company = null;
    try { const r = await this._q("SELECT value FROM settings WHERE key = 'customer_mail'"); company = r.rows[0] && r.rows[0].value && r.rows[0].value.signature; } catch (e) { /* standaard */ }
    const buffer = await buildPdf(toView(row), { company });
    return { buffer, filename: `${ref(row.id)} ${String(row.customer_name || '').replace(/[^\w\- ]+/g, '').trim()}`.trim() + '.pdf' };
  }

  // ---------- ontbrekende verslagen ----------
  /** Afgelopen afspraken (bezoek/werk) zonder verslag of werkbon, nieuwste eerst. */
  async missing({ days = MISSING_LOOKBACK_DAYS, user = null, mine = false, now = new Date() } = {}) {
    const a = this.getAgenda();
    if (!a) throw fail(503, 'De Planning is nog niet beschikbaar.');
    const to = FMT_DAY.format(now);
    const from = addDays(to, -Math.min(Math.max(parseInt(days, 10) || MISSING_LOOKBACK_DAYS, 1), 40));
    const week = await a.week(from, to, { viewer: user, maxAge: 5 * 60 * 1000, quick: true }); // niet wachten op Teamleader; verslagen komen altijd vers uit de databank
    const people = await this.workOrders._people();
    const { isMine } = require('../workorders/workOrderService');
    return week.events.filter((e) => reportMissing(e, now) && !e.private)
      .map((e) => ({
        eventId: e.id, title: e.title, date: e.date, start: e.start, end: e.end, customer: e.customer ? e.customer.name : null,
        dealId: e.dealId || null, visitType: e.visitType, visitTypeLabel: TYPE_LABEL[e.visitType], needs: requirements(e.visitType).report,
        technicians: technicianNames(e.userIds, people), mine: isMine(e, user, people),
      }))
      .filter((x) => !mine || x.mine)
      .sort((x, y) => (y.date + (y.start || '')).localeCompare(x.date + (x.start || '')));
  }

  /** E-mailadressen van de deelnemers (Teamleader-gebruikers en extra teamleden met cockpitlogin). */
  async _emails(userIds) {
    const a = this.getAgenda();
    const out = new Set();
    const { users } = a ? await a.lookups() : { users: [] };
    for (const id of userIds || []) {
      const u = (users || []).find((x) => String(x.id) === String(id));
      if (u && u.email) out.add(String(u.email).toLowerCase());
    }
    const extras = (userIds || []).filter((id) => /^x\d+$/.test(id)).map((id) => Number(id.slice(1)));
    if (extras.length) {
      const r = await this._q('SELECT u.email FROM agenda_members m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1::int[]) AND u.active', [extras]).catch(() => ({ rows: [] }));
      r.rows.forEach((x) => x.email && out.add(String(x.email).toLowerCase()));
    }
    return [...out];
  }

  /**
   * 's Ochtends (7:30–12 u), één keer per dag: per medewerker één mail met de werkbonnen en verslagen die ontbreken
   * (zie reminderStage). Is er van niemand een e-mailadres gekend, dan gaat ze na 5 dagen enkel naar ccEmail.
   */
  async runReminders({ now = new Date() } = {}) {
    if (!this.mailService || !this.mailService.configured || !this.getAgenda()) return { sent: 0, skipped: true };
    const hm = FMT_HM.format(now); const today = FMT_DAY.format(now);
    if (hm < '07:30' || hm > '12:00' || this._remRunning || this._remDay === today) return { sent: 0 };
    this._remRunning = true;
    let sent = 0; let failed = 0;
    try {
      const endDay = (e) => e.endDate || e.date;
      // de Planning geeft hoogstens 42 dagen per keer
      const seen = new Map(); let to = today; const oldest = addDays(today, -REMIND_MAX_DAYS);
      while (to >= oldest && to >= FEATURE_START) {
        const from = [addDays(to, -40), FEATURE_START, oldest].sort().pop();
        // eslint-disable-next-line no-await-in-loop
        for (const e of (await this.getAgenda().week(from, to)).events) if (reportMissing(e, now) && endDay(e) < today) seen.set(String(e.id), e);
        to = addDays(from, -1);
      }
      // "niet te factureren" met reden (bv. niet doorgegaan): geen herinnering meer
      for (const r of (await this._q("SELECT substr(key, 3) AS id FROM billing_check_exempt WHERE key LIKE 'e:%'").catch(() => ({ rows: [] }))).rows) seen.delete(r.id);
      const todo = [...seen.values()].sort((x, y) => (endDay(x) + (x.start || '')).localeCompare(endDay(y) + (y.start || '')));
      const hist = todo.length ? (await this._q("SELECT event_id, to_char(day, 'YYYY-MM-DD') AS day, to_email, cc FROM report_reminders WHERE status = 'sent' AND event_id = ANY($1)", [todo.map((e) => String(e.id))])).rows : [];
      const cc = this.ccEmail;
      const byMail = new Map();
      for (const e of todo) {
        // eslint-disable-next-line no-await-in-loop
        const mails = await this._emails(e.userIds);
        const nobody = !mails.length;
        for (const m of nobody && cc ? [cc] : mails) {
          const stage = reminderStage(endDay(e), today, hist.filter((h) => h.event_id === String(e.id) && h.to_email === m));
          if (!stage || (nobody && stage !== 'cc')) continue;
          if (!byMail.has(m)) byMail.set(m, []);
          byMail.get(m).push({ e, stage, nobody });
        }
      }
      for (const [to2, list] of byMail) {
        const claimed = [];
        for (const x of list) {
          // eslint-disable-next-line no-await-in-loop
          const c = await this._q(`INSERT INTO report_reminders (event_id, day, to_email, cc) VALUES ($1, $2::date, $3, $4)
            ON CONFLICT (event_id, day, to_email) DO UPDATE SET status = 'sent', error = NULL, cc = EXCLUDED.cc WHERE report_reminders.status = 'failed' RETURNING event_id`, [String(x.e.id), today, to2, x.stage === 'cc']);
          if (c.rows.length) claimed.push(x);
        }
        // eerst de gewone, dan apart die met cc: Steven krijgt enkel wat echt blijft liggen
        for (const stage of ['eerste', 'cc']) {
          const part = claimed.filter((x) => x.stage === stage);
          if (!part.length) continue;
          const line = ({ e, nobody }) => {
            const what = requirements(e.visitType).report === 'werkbon' ? 'werkbon' : 'bezoeksverslag';
            const link = `${this.appUrl}#/${what === 'werkbon' ? 'werkbonnen/afspraak' : 'verslagen/afspraak'}/${encodeURIComponent(e.id)}`;
            return `<li><b>${escHtml(e.customer ? e.customer.name || e.title : e.title)}</b> (${endDay(e).split('-').reverse().join('/')} ${escHtml(e.start || '')}) – ${what} ontbreekt · <a href="${link}">invullen</a>${nobody ? ' <i>(geen e-mailadres gekend van wie ingepland was)</i>' : ''}</li>`;
          };
          const n = part.length; const late = stage === 'cc'; const withCc = late && cc && cc !== to2;
          const html = `<p>Hallo,</p><p>${late ? `<b>Voor ${n > 1 ? 'deze afspraken' : 'deze afspraak'} ontbreekt al ${REMIND_CC_DAYS} dagen of langer een werkbon of verslag.</b> Zonder werkbon kunnen we het werk niet factureren.` : `Voor ${n > 1 ? 'deze afspraken' : 'deze afspraak'} ontbreekt nog een werkbon of verslag:`}</p><ul>${part.map(line).join('')}</ul>
            <p>Vul ${n > 1 ? 'ze' : 'het'} vandaag nog in via de Ecofinity-app → <b>Werkbonnen</b>.</p>
            <p style="color:#777; font-size:12px;">Was dit geen bezoek of werk? Zet de soort van de afspraak dan op "Taak".</p>`;
          try {
            // eslint-disable-next-line no-await-in-loop
            await this.mailService.mailer.send({ to: [to2], ...(withCc ? { cc: [cc] } : {}), subject: late ? `Tweede herinnering: werkbon of verslag ontbreekt (${n})` : `Werkbon of verslag ontbreekt (${n})`, html });
            sent += 1;
          } catch (err) {
            failed += 1;
            // eslint-disable-next-line no-await-in-loop
            await this._q("UPDATE report_reminders SET status = 'failed', error = $3 WHERE day = $1 AND to_email = $2 AND event_id = ANY($4)", [today, to2, String(err.message).slice(0, 300), part.map((x) => String(x.e.id))]).catch(() => {});
            console.warn('[verslagen] herinnering mislukt:', err.message);
          }
        }
      }
      if (!failed) this._remDay = today; // mislukt: volgende ronde opnieuw proberen
    } finally { this._remRunning = false; }
    if (sent) console.log(`[verslagen] ${sent} herinnering(en) ontbrekend verslag verstuurd`);
    return { sent };
  }
}

/** PDF van een bezoeksverslag (Buffer). */
function buildPdf(v, { company = null } = {}) {
  return new Promise((resolve, reject) => {
    const comp = Sig.normalizeSignature(company);
    const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: 104, bottom: 76, left: 40, right: 40 }, info: { Title: `Bezoeksverslag ${v.ref}`, Author: 'Ecofinity BV' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const grey = '#666666'; const ink = '#222222';
    const L = 40; const W = doc.page.width - 80;
    doc.fontSize(18).fillColor('#5a9a23').text(`Bezoeksverslag ${v.ref}`);
    doc.fontSize(11).fillColor(grey).text(v.templateLabel || '');
    doc.moveDown(0.6);
    const row = (k, val) => {
      if (!val) return;
      const y = doc.y;
      doc.fontSize(10).fillColor(grey).text(k, L, y, { width: 140 });
      doc.fillColor(ink).text(String(val), L + 145, y, { width: W - 145 });
      doc.x = L; doc.moveDown(0.15);
    };
    const date = DATE_RE.test(v.date) ? FMT_LONG.format(new Date(`${v.date}T12:00:00Z`)) : v.date;
    row('Klant', v.customer || '-');
    row('Datum', `${date}${v.start ? `, ${v.start}${v.end ? `–${v.end}` : ''}` : ''}`);
    row('Afspraak', v.title);
    row('Bezocht door', v.technicians || v.createdBy);
    doc.moveDown(0.5);
    for (const x of v.fields) {
      if (!x.value) continue;
      if (doc.y > 720) doc.addPage();
      const val = x.type === 'date' ? x.value.split('-').reverse().join('/') : x.value;
      if (x.type === 'textarea') {
        doc.moveDown(0.4).fontSize(11).fillColor(ink).text(x.label, L, doc.y, { underline: true });
        doc.moveDown(0.15).fontSize(10).text(val, { width: W });
      } else row(x.label, val);
    }
    doc.moveDown(0.8).fontSize(8).fillColor(grey).text(`Opgemaakt door ${v.createdBy || '-'} op ${FMT_DT.format(new Date(v.createdAt || Date.now()))}${v.updatedBy && String(v.updatedAt) !== String(v.createdAt) ? ` · laatst aangepast door ${v.updatedBy}` : ''}.`, L, doc.y, { width: W });
    decoratePages(doc, comp, `Bezoeksverslag ${v.ref}`);
    doc.end();
  });
}

module.exports = { VisitReportService, DEFAULT_TEMPLATES, cleanTemplates, suggestTemplate, cleanAnswers, reportText, toView, buildPdf, ref };
