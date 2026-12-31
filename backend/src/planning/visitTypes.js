/**
 * Soort afspraak in de Planning (beslissing dec 2026):
 *   bezoek -> bezoeksverslag verplicht (sjabloon per doel), geen LMRA
 *   werk   -> werkbon + LMRA (LMRA ontbreekt = waarschuwing, geen blokkering)
 *   taak   -> geen verslag; wordt zelf "klaar" gezet (tabel agenda_event_done)
 *
 * De soort wordt automatisch voorgesteld uit de koppelingen van de afspraak (deriveVisitType);
 * wie wil kan ze overschrijven (tabel agenda_event_types). Pure functies zijn getest.
 */
const { isRegieDeal } = require('../regie/regieDeal');

const VISIT_TYPES = ['bezoek', 'werk', 'taak'];
const TYPE_LABEL = { bezoek: 'Bezoek', werk: 'Werk', taak: 'Taak' };
/** Ontbrekende verslagen pas tellen vanaf de invoering (oude afspraken hebben er nooit een gehad). */
const FEATURE_START = '2026-12-19';
const MISSING_LOOKBACK_DAYS = 35;
/**
 * Herinnering (beslissing 30/12/2026): de ochtend nadien, na 5 kalenderdagen opnieuw met Steven in cc,
 * daarna elke week met cc zolang verslag of werkbon ontbreekt.
 */
const REMIND_CC_DAYS = 5;
const REMIND_EVERY_DAYS = 7;
const REMIND_MAX_DAYS = 82;

const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
/**
 * Welke herinnering is vandaag aan de beurt? null | 'eerste' | 'cc'. Pure functie.
 * endDay/today: 'YYYY-MM-DD'; sent: eerder verstuurde herinneringen aan deze persoon [{ day, cc }].
 */
function reminderStage(endDay, today, sent = []) {
  const age = dayDiff(endDay, today);
  if (age < 1) return null;
  if (age < REMIND_CC_DAYS) return sent.length ? null : 'eerste';
  const lastCc = sent.filter((s) => s.cc).map((s) => s.day).sort().pop();
  return !lastCc || dayDiff(lastCc, today) >= REMIND_EVERY_DAYS ? 'cc' : null;
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const RE = {
  taak: /\b(taak|taken|intern|kantoor|administratie|overleg|vergadering|meeting|opleiding|magazijn|telefo\w*|bellen|teams)\b/,
  bezoek: /(plaatsbezoek|bezoek|opmeting|adviesgesprek|kennismaking|offerte|demo\b|nazicht|controlebezoek)/,
  werk: /(install|plaatsing|plaatsen|uitvoering|montage|herstel|onderhoud|interventie|service|werken\b|opstart|inregel|levering|aansluit|vervang)/,
};

/** Met een klant gekoppeld is enkel dit nog een taak; "meeting", "overleg", "taak"… is dan gewoon een bezoek. */
const RE_TAAK_KLANT = /\b(intern|kantoor|administratie|opleiding|magazijn|telefo\w*|bellen|teams)\b/;

/**
 * "Controle aangiftes van werken", "Werfmelding": papierwerk, dus een taak (31/12/2026: "werken" gaf ten onrechte werk).
 * Staat er daarnaast echt werk of een bezoek in de titel ("Plaatsing + aangifte van werken"), dan geldt dat.
 */
const RE_ADMIN = /\b(aangift(e|es|en)(\s+(van\s+)?(de\s+)?werken)?|werfmelding(en)?)\b/g;
function isAdminTitle(title) {
  const t = norm(title);
  const rest = t.replace(RE_ADMIN, ' ');
  return rest !== t && !RE.bezoek.test(rest) && !RE.werk.test(rest);
}

/** Soort uit een vrije tekst (activiteitstype of titel); null als niets herkend wordt. linked = klant of deal gekoppeld. */
function typeFromText(text, { linked = false } = {}) {
  const t = norm(text);
  if (!t) return null;
  if ((linked ? RE_TAAK_KLANT : RE.taak).test(t)) return 'taak';
  for (const k of ['bezoek', 'werk']) if (RE[k].test(t)) return k;
  return null;
}

/**
 * Soort van één afspraak. Pure functie.
 * ctx: { override, intervention, projectAppointment, activityName, dealWon (true/false/null) }
 * Geeft { type, source: 'manual'|'auto', reason }.
 */
function deriveVisitType(ev, ctx = {}) {
  if (!ev || ev.kind === 'verlof') return null;
  if (ctx.override && VISIT_TYPES.includes(ctx.override)) return { type: ctx.override, source: 'manual', reason: 'handmatig gekozen' };
  if (ctx.intervention) return { type: 'werk', source: 'auto', reason: 'interventie' };
  if (ctx.projectAppointment) return { type: 'werk', source: 'auto', reason: 'uitvoering van een project' };
  if (isRegieDeal(ev.dealId)) return { type: 'werk', source: 'auto', reason: 'regiewerk' };
  if (isAdminTitle(ev.title)) return { type: 'taak', source: 'auto', reason: 'administratie' };
  const linked = !!(ev.customer || ev.dealId);
  const byActivity = typeFromText(ctx.activityName, { linked });
  if (byActivity) return { type: byActivity, source: 'auto', reason: `soort afspraak "${ctx.activityName}"` };
  const byTitle = typeFromText(ev.title, { linked });
  if (byTitle) return { type: byTitle, source: 'auto', reason: 'titel' };
  if (!linked) return { type: 'taak', source: 'auto', reason: 'geen klant gekoppeld' };
  // "Meeting", "Overleg"… bij een klant: standaard bezoek (beslissing 23/12/2026), ook bij een gewonnen deal
  if (RE.taak.test(norm(ctx.activityName))) return { type: 'bezoek', source: 'auto', reason: 'klant gekoppeld' };
  if (ev.dealId && ctx.dealWon === true) return { type: 'werk', source: 'auto', reason: 'gewonnen deal' };
  if (ev.dealId) return { type: 'bezoek', source: 'auto', reason: 'open offerte' };
  return { type: 'bezoek', source: 'auto', reason: 'klant gekoppeld' };
}

/** Is de afspraak voorbij? (einddatum + einduur in Brussel) */
const FMT_NOW = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Brussels', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const nowLocal = (now = new Date()) => FMT_NOW.format(now).replace('T', ' '); // "2026-12-19 07:44"
function isEnded(ev, now = new Date()) {
  return `${ev.endDate || ev.date} ${ev.end || '23:59'}` <= nowLocal(now);
}

/** Ontbreekt het verplichte verslag? Pure functie. */
function reportMissing(ev, now = new Date(), { since = FEATURE_START } = {}) {
  if (!ev || !ev.visitType || ev.visitType === 'taak' || ev.report) return false;
  if ((ev.endDate || ev.date) < since) return false;
  return isEnded(ev, now);
}

/** Wat de app/cockpit moet doen bij deze afspraak (pure functie). */
function requirements(type) {
  return { report: type === 'bezoek' ? 'bezoeksverslag' : type === 'werk' ? 'werkbon' : null, lmra: type === 'werk' };
}

/**
 * Afspraken aanvullen met visitType, visitTypeSource, visitTypeReason, report, reportMissing;
 * bij een taak ook done/doneBy (klaar gezet in de cockpit gaat voor op de status uit Teamleader).
 * q = (sql, params) => Promise<{rows}>; events = agenda-items (met workOrder-vlag).
 */
async function annotateEvents(q, events, { activityTypes = [], now = new Date() } = {}) {
  const list = (events || []).filter((e) => e && e.kind !== 'verlof');
  if (!list.length) return events;
  const ids = list.map((e) => String(e.id));
  const dealIds = [...new Set(list.map((e) => e.dealId).filter(Boolean))];
  const safe = (p) => p.then((r) => r.rows).catch(() => []);
  const [ov, iv, pa, pi, won, vr, dn] = await Promise.all([
    safe(q('SELECT event_id, visit_type FROM agenda_event_types WHERE event_id = ANY($1)', [ids])),
    safe(q('SELECT event_id FROM interventions WHERE event_id = ANY($1)', [ids])),
    safe(q('SELECT event_id FROM project_appointments WHERE event_id = ANY($1)', [ids])),
    safe(q('SELECT event_id FROM project_installations WHERE event_id = ANY($1)', [ids])),
    dealIds.length ? safe(q('SELECT deal_id FROM deals WHERE deal_id = ANY($1)', [dealIds])) : Promise.resolve([]),
    safe(q('SELECT id, event_id FROM visit_reports WHERE event_id = ANY($1)', [ids])),
    safe(q('SELECT event_id, done, set_by FROM agenda_event_done WHERE event_id = ANY($1)', [ids])),
  ]);
  const overrides = new Map(ov.map((r) => [r.event_id, r.visit_type]));
  const ivSet = new Set(iv.map((r) => r.event_id));
  const paSet = new Set([...pa, ...pi].map((r) => r.event_id));
  const wonSet = new Set(won.map((r) => r.deal_id));
  const vrBy = new Map(vr.map((r) => [r.event_id, Number(r.id)]));
  const doneBy = new Map(dn.map((r) => [r.event_id, r]));
  const actNames = new Map((activityTypes || []).map((t) => [t.id, t.name]));
  for (const e of list) {
    const id = String(e.id);
    const d = deriveVisitType(e, {
      override: overrides.get(id), intervention: ivSet.has(id), projectAppointment: paSet.has(id),
      activityName: e.activityTypeId ? actNames.get(e.activityTypeId) : null,
      dealWon: e.dealId ? wonSet.has(e.dealId) : null,
    });
    if (!d) continue;
    e.visitType = d.type; e.visitTypeSource = d.source; e.visitTypeReason = d.reason;
    e.visitReportId = vrBy.get(id) || null;
    e.report = !!(e.workOrder || e.visitReportId);
    e.reportMissing = reportMissing(e, now);
    const own = d.type === 'taak' ? doneBy.get(id) : null;
    if (own) { e.done = !!own.done; e.doneBy = own.done ? own.set_by || null : null; }
  }
  return events;
}

module.exports = { reminderStage, REMIND_CC_DAYS, REMIND_EVERY_DAYS, REMIND_MAX_DAYS, VISIT_TYPES, TYPE_LABEL, FEATURE_START, MISSING_LOOKBACK_DAYS, deriveVisitType, typeFromText, isEnded, reportMissing, requirements, annotateEvents, nowLocal };
