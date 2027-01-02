/**
 * "Alles gefactureerd?" — sluitende controle vanaf 1 januari 2027.
 * Elke voorbije afspraak krijgt precies één status; wat nog iets vraagt, blijft open staan tot het opgelost is of tot
 * iemand een reden geeft waarom het niet gefactureerd wordt. Ook uren en werkbonnen zonder afspraak en achteraf
 * verwijderde afspraken komen erin. Leest enkel: er wordt hier niets gefactureerd.
 */
const { annotateEvents, isEnded } = require('../planning/visitTypes');
const { applyEventProjects, setEventProject } = require('../planning/eventProject');
const { localToItem } = require('../planning/agendaService');
const { buildDays, cleanState } = require('../regie/regieService');
const { isRegieDeal } = require('../regie/regieDeal');

const START = '2027-01-01';
const TRIAL = '2026-12-07'; // proefweken: te bekijken, tellen niet mee
const fail = (status, message) => Object.assign(new Error(message), { status });
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/; const KEY_RE = /^([euw]):([A-Za-z0-9-]{1,64})$/; const ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const refsOf = (r) => (typeof r === 'string' ? JSON.parse(r) : r || []);
const isCall = (t) => /^\s*(incoming|outgoing|inkomend|uitgaand|missed)\s*-\s*\+?\d/i.test(t || '');
const monday = (day) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const euro = (n) => `€ ${r2(n).toLocaleString('nl-BE', { minimumFractionDigits: 2 })}`;
const hrs = (h) => `${String(r2(h)).replace('.', ',')} u`;

/** todo = iets te doen; wacht = concept staat klaar in Teamleader; ok = in orde. */
const LEVEL = { verslag: 'todo', klant: 'todo', project: 'todo', taakklant: 'todo', interventie: 'todo', uren: 'todo', uit: 'todo', extra: 'todo', openvast: 'todo', weg: 'todo', klaar: 'todo', concept: 'wacht', gefactureerd: 'ok', vast: 'ok', garantie: 'ok', bezoek: 'ok', vrij: 'ok' };
const st = (state, note = null) => ({ state, level: LEVEL[state], note });

/** Facturen waarop werk staat -> status (pure functie). state per factuur: 'concept' | 'gefactureerd'. */
const invoiced = (list) => { const l = list.filter(Boolean); const c = l.filter((i) => i.state === 'concept'); return c.length ? st('concept') : st('gefactureerd', l.map((i) => i.number).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(', ') || null); };

/** Regiewerk: de uren en werkbonnen van deze afspraak op het project (pure functie, getest). */
function regieStatus({ rows, materials: allMaterials = [], mode, noKeys }) {
  const materials = allMaterials.filter((m) => m.on !== false || m.billed); // dag uitgevinkt in "Regie factureren"
  const on = rows.filter((r) => r.on);
  const open = on.filter((r) => !r.billed); const mat = materials.filter((m) => !m.billed);
  if (open.length) return st('klaar', hrs(open.reduce((s, r) => s + r.hours, 0)));
  if (mat.length) return st('klaar', `${mat.length} materiaal`);
  if (on.length || materials.length) return invoiced([...on.map((r) => r.invoice), ...materials.map((m) => m.invoice)]);
  if (rows.length) return mode === 'bovenop' ? st('vast', 'uren horen bij de vaste prijs') : st('uit');
  return st('uren', noKeys || null);
}

/** Vaste prijs: volgt het project (pure functie, getest). */
function fixedStatus({ day, closed, bill }) {
  if (!closed || !bill) return st('vast', closed ? null : 'project loopt nog');
  if (bill.state === 'niets') return st('openvast', 'project is afgewerkt, nog niets gefactureerd');
  if (bill.state === 'deels') return st('openvast', `project is afgewerkt, nog ${euro(bill.open)} te factureren`);
  if (bill.lastDate && day > bill.lastDate && !bill.drafts) return st('extra', `laatste factuur van ${bill.lastDate.split('-').reverse().join('/')}`);
  return st('vast', bill.drafts ? 'concept staat klaar' : 'project volledig gefactureerd');
}

/**
 * Status van één voorbije afspraak (of werkbon zonder afspraak). Pure functie, getest.
 * x: { kind, visitType, report, customer, dealId, day }
 * worked: bezoek met werkbon in plaats van bezoeksverslag, niet enkel door kantoor (Steven, Isabel)
 * ctx: { exempt, intervention {billing, invoice}, project {closed, mode}, bill, regie {rows, materials} }
 */
function decide(x, ctx = {}) {
  if (ctx.exempt) return st('vrij', ctx.exempt);
  if (x.kind === 'weg') return st('weg');
  if (x.visitType === 'taak') return x.customer || x.dealId ? st('taakklant') : null; // zonder klant: korte lijst onderaan
  if (!x.report) return st('verslag');
  // een technieker die op "bezoek" een werkbon maakte, heeft gewerkt: dat gaat gewoon de facturatiecontrole in
  if (x.visitType === 'bezoek' && !x.worked) return x.customer || x.dealId ? st('bezoek') : st('klant');
  const iv = ctx.intervention;
  if (iv && iv.billing === 'garantie') return st('garantie');
  if (iv && iv.billing === 'betalend') return iv.invoice ? invoiced([iv.invoice]) : st('klaar', 'interventie');
  if (iv && iv.billing === 'te_bepalen' && !ctx.project) return st('interventie');
  if (!ctx.project) return x.customer ? st('project', x.worked ? 'bezoek met werkbon' : null) : st('klant');
  if (ctx.project.mode !== 'vast') return regieStatus({ ...(ctx.regie || { rows: [] }), mode: ctx.project.mode });
  return fixedStatus({ day: x.day, closed: ctx.project.closed, bill: ctx.bill });
}

class BillingCheckService {
  constructor({ pool, agenda, ledger, openWork, time, start = START, trial = TRIAL }) { Object.assign(this, { pool, agenda, ledger, openWork, time, start, trial }); this._cache = null; }

  async _q(sql, p = []) { return (await this.pool.query(sql, p)).rows; }

  invalidate() { this._cache = null; }

  /** Facturatie van elke bestelling, uit het facturatieoverzicht. */
  async _bills() {
    const { LedgerService } = require('./ledgerService'); const out = new Map();
    for (const c of (await this.ledger._build()).customers) for (const w of c.items) if (w.dealId) {
      const dates = w.lines.filter((l) => l.number && !l.credit && l.date).map((l) => String(l.date).slice(0, 10)).sort();
      out.set(w.dealId, { ...LedgerService.billingState(w), lastDate: dates.pop() || null });
    }
    return out;
  }

  async _build(now, excluded) {
    const today = FMT_DAY.format(now); const from = this.trial;
    const [copy, localRows, exempt, users, lookups] = await Promise.all([
      this.agenda.copy.ending(from, today), this._q("SELECT * FROM agenda_local_events WHERE kind <> 'verlof' AND end_date BETWEEN $1::date AND $2::date", [from, today]),
      this._q('SELECT key, reason, author, created_at FROM billing_check_exempt'), this.agenda._people(), this.agenda.lookups(),
    ]);
    const free = new Map(exempt.map((e) => [e.key, e])); const who = new Map(users.map((u) => [String(u.id), u.name]));
    const live = [...copy.filter((e) => !e.goneAt), ...localRows.map(localToItem)]; const gone = copy.filter((e) => e.goneAt);
    const all = [...live, ...gone]; const ids = all.map((e) => e.id);
    const q = (sql, p) => this.pool.query(sql, p);
    const [extras, tlWo, orders, ivs] = await Promise.all([
      this._q('SELECT tl_event_id, member_id FROM agenda_event_extras WHERE tl_event_id = ANY($1)', [ids]),
      this._q('SELECT event_id FROM agenda_tl_status WHERE work_order AND event_id = ANY($1)', [ids]),
      this._q(`SELECT w.*, w.work_date::text AS day, COALESCE(w.event_id, i.event_id) AS ev FROM work_orders w LEFT JOIN interventions i ON i.id = w.intervention_id WHERE w.work_date >= $1::date - 30`, [from]),
      this._q('SELECT id, event_id, billing, invoice_id, project_id FROM interventions WHERE event_id = ANY($1) OR id IN (SELECT intervention_id FROM work_orders WHERE work_date >= $2::date - 30)', [ids, from]),
    ]);
    const byId = new Map(all.map((e) => [e.id, e]));
    for (const r of extras) byId.get(r.tl_event_id).userIds.push(`x${r.member_id}`);
    const withOrder = new Set([...tlWo.map((r) => r.event_id), ...orders.map((o) => o.ev).filter(Boolean)]);
    for (const e of all) e.workOrder = withOrder.has(e.id);
    await applyEventProjects(q, all); await annotateEvents(q, all, { activityTypes: lookups.activityTypes, now });

    const projects = await this._q(`SELECT p.project_id, p.deal_id, COALESCE(p.project_title, d.title) AS title, p.closed, d.customer, d.customer_id, d.customer_tl_id, g.data FROM projects p JOIN deals d ON d.deal_id = p.deal_id LEFT JOIN project_regie g ON g.project_id = p.project_id`);
    for (const p of projects) { p.state = cleanState(p.data || {}); p.mode = isRegieDeal(p.deal_id) && p.state.mode === 'vast' ? 'volledig' : p.state.mode; }
    const byDeal = new Map(projects.map((p) => [p.deal_id, p])); const byProject = new Map(projects.map((p) => [p.project_id, p]));

    // facturen: wat op een regiefactuur of een interventiefactuur staat
    const tl = new Map((await this._q('SELECT id, status, number FROM tl_invoices')).map((i) => [i.id, i]));
    const inv = (id, at) => { const i = tl.get(id); if (i) return { state: i.status === 'draft' ? 'concept' : 'gefactureerd', number: i.number }; return !at || now - new Date(at) < 2 * 3600000 ? { state: 'concept', number: null } : null; }; // pas gemaakt: nog niet ingelezen; anders gewist
    const billed = new Map();
    for (const r of await this._q('SELECT project_id, invoice_id, keys, created_at FROM regie_invoices')) { const i = inv(r.invoice_id, r.created_at); if (!i) continue; if (!billed.has(r.project_id)) billed.set(r.project_id, new Map()); for (const k of r.keys || []) billed.get(r.project_id).set(k, i); }

    const entries = (await this._q(`SELECT id, user_id, customer_id, started_on::text AS date, duration_seconds, description, invoiceable, refs, COALESCE(manual_project_id, project_id) AS project FROM time_entries WHERE started_on >= $1::date - 30 AND started_on <= $2::date`, [from, today])).filter((e) => !isCall(e.description));
    const regieDays = new Map();
    const daysOf = (p) => {
      if (!regieDays.has(p.project_id)) {
        const keys = billed.get(p.project_id) || new Map();
        const wos = orders.filter((o) => o.project_id === p.project_id || o.deal_id === p.deal_id).map((o) => ({ id: Number(o.id), ref: null, date: o.day, hours: Number(o.hours) || 0, travel: o.travel, materials: Array.isArray(o.materials) ? o.materials : [], technicians: o.technicians }));
        const built = buildDays({ entries: entries.filter((e) => e.project === p.project_id).map((e) => ({ id: e.id, user: who.get(e.user_id) || null, date: e.date, hours: e.duration_seconds / 3600, text: e.description, invoiceable: e.invoiceable })), workOrders: wos, state: p.state, billed: new Set(keys.keys()) });
        for (const d of built.days) { d.rows.forEach((r) => { r.invoice = keys.get(r.key) || null; }); d.materials.forEach((m) => { m.invoice = m.billed ? keys.get(m.key) || null : null; }); }
        regieDays.set(p.project_id, new Map(built.days.map((d) => [d.date, d])));
      }
      return regieDays.get(p.project_id);
    };
    const pick = (p, { from: a, to: b, test }) => { const out = { rows: [], materials: [] }; for (const [d, x] of daysOf(p)) if (d >= a && d <= b) { out.rows.push(...x.rows.filter((r) => test(r.key))); out.materials.push(...x.materials.filter((m) => test(m.key))); } return out; };
    const bills = await this._bills(); const entryUser = new Map(entries.map((e) => [`u:${e.id}`, e.user_id]));
    const ivBy = new Map(); for (const i of ivs) { const v = { billing: i.billing, invoice: i.invoice_id ? inv(i.invoice_id) : null }; ivBy.set(`i${i.id}`, v); if (i.event_id) ivBy.set(i.event_id, v); }

    const rows = []; const tasks = [];
    const push = (key, x, status) => {
      const f = free.get(key); const p = x.project;
      rows.push({ key, week: monday(x.day), date: x.date || x.day, endDate: x.day, start: x.start || null, end: x.end || null, title: x.title || '', eventId: x.eventId || null, workOrderId: x.workOrderId || null, visitType: x.visitType || null, kind: x.kind,
        customer: x.customer ? { id: x.customer.id, type: x.customer.type || 'contact', name: x.customer.name || (p && p.customer) || null } : p ? { id: p.customer_tl_id || p.customer_id, type: 'contact', name: p.customer } : null, who: x.who || '',
        project: p ? { id: p.project_id, dealId: p.deal_id, title: p.title, regie: p.mode !== 'vast', closed: !!p.closed } : null, ...status, exemptBy: f ? f.author : null });
    };
    const names = (list) => (list || []).map((u) => who.get(String(u))).filter(Boolean).join(', ');

    for (const e of all) {
      const day = e.endDate || e.date; const key = `e:${e.id}`; const own = orders.filter((o) => o.ev === e.id);
      if (e.goneAt) {
        // enkel wat op of na de dag zelf verdwenen is; staat er een andere afspraak bij dezelfde klant die dag, dan is ze vervangen
        if (FMT_DAY.format(new Date(e.goneAt)) < e.date || e.visitType === 'taak' || !(e.customer || e.dealId) || own.length) continue;
        if (live.some((x) => x.date === e.date && ((x.customer && e.customer && x.customer.id === e.customer.id) || (x.dealId && x.dealId === e.dealId)))) continue;
      } else if (!isEnded(e, now)) continue;
      const wp = own.map((o) => byProject.get(o.project_id) || byDeal.get(o.deal_id)).find(Boolean);
      const project = byDeal.get(e.dealId) || wp || null; const x = { ...e, kind: e.goneAt ? 'weg' : 'afspraak', worked: e.visitType === 'bezoek' && e.workOrder && !e.visitReportId && e.userIds.some((u) => !excluded.includes(u)), eventId: e.id, day, project, who: names(e.userIds) };
      const orderKeys = new Set(own.flatMap((o) => [`w:${o.id}`, `m:${o.id}`]));
      const regie = project && project.mode !== 'vast' ? pick(project, { from: e.date, to: day, test: (k) => orderKeys.has(k) || e.userIds.includes(entryUser.get(k)) }) : null;
      const status = decide(x, { exempt: free.has(key) ? free.get(key).reason : null, intervention: ivBy.get(e.id), project, bill: project && bills.get(project.deal_id), regie });
      if (status) push(key, x, status); else tasks.push({ eventId: e.id, week: monday(day), date: e.date, start: e.start, title: e.title, who: names(e.userIds) });
    }

    // werkbonnen zonder (bestaande) afspraak
    const known = new Set(live.map((e) => e.id)); const other = [...new Set(orders.map((o) => o.ev).filter((id) => id && !known.has(id)))];
    if (other.length) for (const r of await this._q("SELECT event_id AS id FROM agenda_copy WHERE gone_at IS NULL AND event_id = ANY($1) UNION SELECT 'L' || id FROM agenda_local_events WHERE 'L' || id = ANY($1)", [other])) known.add(r.id);
    for (const o of orders) {
      if (o.day < from || o.day > today || (o.ev && known.has(o.ev))) continue;
      const key = `w:${o.id}`; const project = byProject.get(o.project_id) || byDeal.get(o.deal_id) || null;
      const x = { kind: 'werkbon', visitType: 'werk', report: true, day: o.day, start: o.start_time, end: o.end_time, title: o.title || o.text.slice(0, 80), workOrderId: Number(o.id), customer: o.customer_id ? { id: o.customer_id, type: o.customer_type, name: o.customer_name } : o.customer_name ? { id: null, name: o.customer_name } : null, project, who: o.technicians || o.created_by || '' };
      const regie = project && project.mode !== 'vast' ? pick(project, { from: o.day, to: o.day, test: (k) => k === key || k === `m:${o.id}` }) : null;
      push(key, x, decide(x, { exempt: free.has(key) ? free.get(key).reason : null, intervention: ivBy.get(o.ev) || ivBy.get(`i${o.intervention_id}`), project, bill: project && bills.get(project.deal_id), regie }));
    }

    // uren uit Teamleader zonder afspraak: zelfde medewerker, dag en klant (of project)
    const skip = new Set(excluded); const ignored = new Set((await this._q('SELECT key FROM work_ignored')).map((r) => r.key)); const loose = [];
    for (const n of entries) {
      if (n.date < from || !n.customer_id || skip.has(n.user_id)) continue;
      const p = byProject.get(n.project) || null; const key = `u:${n.id}`;
      const hit = live.some((e) => e.date <= n.date && (e.endDate || e.date) >= n.date && e.userIds.includes(n.user_id) && e.visitType !== 'taak' && (!e.customer || e.customer.id === n.customer_id || (p && e.dealId === p.deal_id)));
      if (hit || (p && p.mode === 'vast')) continue;
      loose.push({ n, p, key });
    }
    await this.openWork._customerNames(new Map(loose.map(({ n }) => [n.customer_id, refsOf(n.refs).some((x) => x.id === n.customer_id && x.type === 'company') ? 'company' : 'contact']))).catch(() => {});
    for (const { n, p, key } of loose) {
      const x = { kind: 'uren', visitType: 'werk', report: true, day: n.date, title: /^\s*werkbon\s*$/i.test(n.description || '') ? '' : n.description || '', customer: { id: n.customer_id, type: refsOf(n.refs).some((x) => x.id === n.customer_id && x.type === 'company') ? 'company' : 'contact', name: this.openWork._names.get(n.customer_id) || null }, project: p, who: who.get(n.user_id) || '', hours: r2(n.duration_seconds / 3600) };
      const status = decide(x, { exempt: free.has(key) ? free.get(key).reason : ignored.has(key) ? 'niet factureren (Zonder project)' : null, project: p, regie: p ? pick(p, { from: n.date, to: n.date, test: (k) => k === key }) : null });
      push(key, x, status.note ? status : { ...status, note: hrs(x.hours) });
    }
    rows.sort((a, b) => (a.endDate + (a.start || '')).localeCompare(b.endDate + (b.start || '')));
    tasks.sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));
    return { rows, tasks, projects };
  }

  async _data({ now = new Date(), excluded = [], fresh = false } = {}) {
    if (!fresh && this._cache && Date.now() - this._cache.at < 60000) return this._cache.data;
    if (!this._busy) this._busy = this._build(now, excluded).then((data) => { this._cache = { at: Date.now(), data }; return data; }).finally(() => { this._busy = null; });
    return this._busy;
  }

  /** week = maandag, of leeg voor alles wat sinds de start nog open staat. */
  async overview({ week = null, ...opts } = {}) {
    if (week && !DAY_RE.test(week)) throw fail(400, 'Ongeldige week.');
    if (!this.agenda.copy || !(await this.agenda.copy.fullAt())) return { preparing: true, start: this.start, weeks: [], rows: [], tasks: [], projects: {} };
    const now = opts.now || new Date(); const today = FMT_DAY.format(now); const { rows, tasks, projects } = await this._data(opts);
    const closed = new Map((await this._q("SELECT to_char(week, 'YYYY-MM-DD') AS week, closed_by, closed_at FROM billing_check_weeks")).map((w) => [w.week, w]));
    const counts = (r) => r.endDate >= this.start; const weeks = [];
    for (let w = monday(this.trial); w <= monday(today); w = addDays(w, 7)) {
      // de week van 1 januari telt vanaf 1 januari; proefweken tonen alles
      const trial = addDays(w, 6) < this.start; const l = rows.filter((r) => r.week === w && (trial || counts(r))); const c = closed.get(w); const n = (k) => l.filter((r) => r.level === k).length;
      weeks.push({ week: w, to: addDays(w, 6), trial, total: l.length, todo: n('todo'), wait: n('wacht'), ok: n('ok'), over: addDays(w, 6) < today, closedBy: c ? c.closed_by || 'onbekend' : null, closedAt: c ? c.closed_at : null });
    }
    const wk = week ? weeks.find((w) => w.week === week) : null; if (week && !wk) throw fail(404, 'Deze week bestaat niet in het overzicht.');
    const shown = rows.filter((r) => (wk ? r.week === week && (wk.trial || counts(r)) : counts(r) && r.level !== 'ok'));
    const cust = new Set(shown.filter((r) => ['project', 'uren', 'extra', 'klant'].includes(r.state) && r.customer).map((r) => r.customer.id)); const list = {};
    for (const p of projects) for (const id of new Set([p.customer_id, p.customer_tl_id])) if (id && cust.has(id)) (list[id] = list[id] || []).push({ id: p.project_id, title: p.title, regie: p.mode !== 'vast', closed: !!p.closed });
    for (const l of Object.values(list)) l.sort((a, b) => a.closed - b.closed || b.regie - a.regie || a.title.localeCompare(b.title));
    return { start: this.start, today, week, weeks, rows: shown, tasks: wk ? tasks.filter((t) => t.week === week && (wk.trial || t.date >= this.start)) : [], projects: list, refreshedAt: (this.agenda.copy.lastRun && this.agenda.copy.lastRun.at) || null };
  }

  async _event(id) {
    const local = /^L\d{1,9}$/.test(id) ? (await this._q('SELECT * FROM agenda_local_events WHERE id = $1', [Number(id.slice(1))])).map(localToItem)[0] : (await this.agenda.copy.byId(id));
    if (!local) throw fail(404, 'Afspraak niet gevonden.');
    return local;
  }

  /** Project op de afspraak (blijft in de cockpit), met de werkbon en de nog losse uren van die dag erbij. */
  async link({ key, projectId } = {}, author = null) {
    const m = KEY_RE.exec(String(key || '')); if (!m) throw fail(400, 'Ongeldige regel.');
    if (!ID_RE.test(String(projectId || ''))) throw fail(400, 'Kies een project.');
    if (m[1] !== 'e') { const r = await this.openWork.assign({ projectId, keys: [key] }, author); this.invalidate(); return r; }
    const p = (await this._q('SELECT p.project_id, p.deal_id, d.customer_id, d.customer_tl_id FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1', [projectId]))[0]; if (!p) throw fail(404, 'Project niet gevonden.');
    const e = await this._event(m[2]); const cid = e.customer && e.customer.id;
    if (cid && ![p.customer_id, p.customer_tl_id].includes(cid)) throw fail(409, 'Dit project is van een andere klant.');
    // stond het werk op een ander project (bv. al afgewerkt), dan verhuist alles mee, behalve wat al op een regiefactuur staat
    await applyEventProjects((s, a) => this.pool.query(s, a), [e]);
    const own = await this._q('SELECT id, project_id FROM work_orders WHERE event_id = $1', [e.id]);
    const prev = [...new Set([...(await this._q('SELECT project_id FROM projects WHERE deal_id = $1', [e.dealId])).map((r) => r.project_id), ...own.map((o) => o.project_id)])].filter((x) => x && x !== p.project_id);
    const l = !cid || !e.userIds.length ? [] : (await this._q(`SELECT id, description FROM time_entries WHERE customer_id = $1 AND started_on BETWEEN $2::date AND $3::date AND user_id = ANY($4::text[])
      AND (COALESCE(manual_project_id, project_id) IS NULL OR COALESCE(manual_project_id, project_id) = ANY($5::text[]))`, [cid, e.date, e.endDate || e.date, e.userIds, prev])).filter((x) => !isCall(x.description));
    if (prev.length) {
      const keys = new Set((await this._q('SELECT keys FROM regie_invoices WHERE project_id = ANY($1)', [prev])).flatMap((r) => r.keys || []));
      if ([...own.flatMap((o) => [`w:${o.id}`, `m:${o.id}`]), ...l.map((x) => `u:${x.id}`)].some((k) => keys.has(k))) throw fail(409, 'Dit werk staat al op een regiefactuur van een ander project.');
    }
    await setEventProject((s, a) => this.pool.query(s, a), e.id, p.deal_id, author);
    const wos = (await this.pool.query('UPDATE work_orders SET project_id = $2, deal_id = $3 WHERE event_id = $1', [e.id, p.project_id, p.deal_id])).rowCount;
    if (wos && isRegieDeal(p.deal_id)) await this.pool.query('UPDATE deals SET deal_closed_at = LEAST(deal_closed_at, (SELECT min(work_date) FROM work_orders WHERE project_id = $2)) WHERE deal_id = $1', [p.deal_id, p.project_id]);
    const hours = l.length ? (await this.pool.query('UPDATE time_entries SET manual_project_id = $2 WHERE id = ANY($1::text[])', [l.map((x) => x.id), p.project_id])).rowCount : 0;
    if (hours) await this.time._regieDate(p.project_id);
    this.agenda.invalidate(); this.invalidate();
    return { ok: true, workOrders: wos, hours };
  }

  /** Nieuw regieproject voor deze regel, met de standaardtarieven. */
  async regie({ key, title, vat } = {}, author = null) {
    const m = KEY_RE.exec(String(key || '')); if (!m) throw fail(400, 'Ongeldige regel.');
    const row = (await this._data()).rows.find((r) => r.key === key); if (!row) throw fail(404, 'Regel niet gevonden. Vernieuw het overzicht.');
    if (!row.customer || !row.customer.id) throw fail(400, 'Zet eerst een klant op deze afspraak.');
    const p = await this.openWork.create({ customerId: row.customer.id, customer: row.customer, title, vat, stage: 'klaar', keys: [] }, author);
    return { ...p, ...(await this.link({ key, projectId: p.projectId }, author)) };
  }

  /** Niet te factureren: altijd met reden. Lege reden = opnieuw meetellen. */
  async exempt({ key, reason } = {}, author = null) {
    const m = KEY_RE.exec(String(key || '')); if (!m) throw fail(400, 'Ongeldige regel.');
    const text = String(reason == null ? '' : reason).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (reason === null) {
      await this.pool.query('DELETE FROM billing_check_exempt WHERE key = $1', [key]); if (m[1] !== 'e') await this.pool.query('DELETE FROM work_ignored WHERE key = $1', [key]);
    } else {
      if (text.length < 3) throw fail(400, 'Geef een reden op.');
      await this.pool.query('INSERT INTO billing_check_exempt (key, reason, author) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET reason = EXCLUDED.reason, author = EXCLUDED.author, created_at = now()', [key, text, author]);
      if (m[1] !== 'e') await this.pool.query('INSERT INTO work_ignored (key, author) VALUES ($1,$2) ON CONFLICT DO NOTHING', [key, author]); // ook weg uit "Zonder project"
    }
    this.invalidate(); return { ok: true };
  }

  /** Week afsluiten kan pas als er niets meer te doen is. Komt er later toch iets bij, dan toont het overzicht dat. */
  async closeWeek({ week, closed } = {}, author = null, opts = {}) {
    const o = await this.overview({ ...opts, week: String(week || ''), fresh: true }); const w = (o.weeks || []).find((x) => x.week === week);
    if (!w) throw fail(400, 'Ongeldige week.');
    if (closed === false) { await this.pool.query('DELETE FROM billing_check_weeks WHERE week = $1::date', [week]); return { ok: true }; }
    if (w.trial) throw fail(409, 'Dit is een proefweek: de controle telt vanaf 1 januari 2027.');
    if (!w.over) throw fail(409, 'Deze week is nog bezig.');
    if (w.todo) throw fail(409, `Er ${w.todo === 1 ? 'staat' : 'staan'} nog ${w.todo} ${w.todo === 1 ? 'punt' : 'punten'} open.`);
    await this.pool.query('INSERT INTO billing_check_weeks (week, closed_by) VALUES ($1::date, $2) ON CONFLICT (week) DO UPDATE SET closed_by = EXCLUDED.closed_by, closed_at = now()', [week, author]);
    return { ok: true };
  }
}

module.exports = { BillingCheckService, decide, regieStatus, fixedStatus, monday, START, TRIAL };
