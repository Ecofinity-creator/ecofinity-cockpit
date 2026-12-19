/**
 * Uitvoeringsafspraak: voorstel aan de klant -> bevestiging door de klant.
 *
 * Flow (Kanban):
 *  1. "Uitvoering in te plannen" op klaar -> datum/uur kiezen in de popup. De cockpit zet de
 *     afspraak in de Teamleader-agenda (events.create, gekoppeld aan deal + klant) en mailt de
 *     klant een VOORSTEL ("past deze datum?"). Project staat op "Uitvoering ingepland", status
 *     "wacht op bevestiging klant".
 *  2. Klant akkoord -> op de kaart "bevestigd" aanvinken -> bevestigingsmail; de afspraak in
 *     Teamleader verliest "(voorstel)" in de titel. Kaart toont ✅.
 *  3. Klant wil een andere datum -> nieuw voorstel: afspraak in Teamleader verzet (events.update),
 *     nieuwe voorstelmail, bevestiging terug op "wacht".
 *
 * Teamleader: events.create/events.update (title, activity_type_id, starts_at, ends_at, attendees
 * [{type:'user',id}], links [{type:'deal'|'contact'|'company', id}]). De agendasync
 * (installationSync) leest de afspraak daarna gewoon mee.
 */
const TZ = 'Europe/Brussels';
const SETTINGS_KEY = 'planning_defaults';
const LOOKUP_TTL_MS = 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PROPOSAL_TAG = ' (voorstel)';
const DESC_PROPOSED = 'Datum voorgesteld aan de klant via de Ecofinity-cockpit — wacht op bevestiging.';
const FMT_DAY = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
/** Beschrijving van de afspraak in Teamleader na bevestiging. */
function confirmedDescription(author, at = new Date()) {
  const via = author === 'klant via mail' ? ' (antwoord per mail)' : author ? ` (aangevinkt door ${author})` : '';
  return `Datum bevestigd door de klant op ${FMT_DAY.format(at)}${via}.`;
}

const FMT_PARTS = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Belgische lokale datum + uur -> UTC in Teamleader-formaat (2026-12-01T07:00:00+00:00). */
function brusselsToUtc(date, time) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // offset van Brussel op dat moment (winter +1, zomer +2)
  const p = Object.fromEntries(FMT_PARTS.formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const asLocal = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const utc = guess - (asLocal - guess);
  return new Date(utc).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Regel voor de agendabeschrijving bij een meerdaagse uitvoering. */
function multiDayNote(slot) {
  if (!slot || !slot.endDate || slot.endDate === slot.date) return '';
  const f = (d) => d.split('-').reverse().join('/');
  return `\nMeerdaagse uitvoering: ${f(slot.date)} t/m ${f(slot.endDate)}${slot.start && slot.end ? `, telkens van ${slot.start} tot ${slot.end}` : ''}.`;
}

function validateSlot({ date, start, end, endDate }) {
  if (!DATE_RE.test(String(date || ''))) throw fail(400, 'Kies een uitvoeringsdatum.');
  // meerdaags: laatste dag (inclusief), max. 3 weken na de eerste dag
  let last = endDate && String(endDate) !== String(date) ? String(endDate) : null;
  if (last && !DATE_RE.test(last)) throw fail(400, 'Ongeldige laatste dag.');
  if (last && last < String(date)) throw fail(400, 'De laatste dag moet na de eerste dag liggen.');
  if (last && (Date.parse(last) - Date.parse(String(date))) / 864e5 > 21) throw fail(400, 'Een meerdaagse uitvoering kan maximaal 3 weken duren.');
  const s = start ? String(start) : '08:00';
  const e = end ? String(end) : null;
  if (!TIME_RE.test(s)) throw fail(400, 'Ongeldig beginuur.');
  if (e && !TIME_RE.test(e)) throw fail(400, 'Ongeldig einduur.');
  if (e && e <= s) throw fail(400, 'Het einduur moet na het beginuur liggen.');
  return { date: String(date), start: s, end: e || '17:00', endDate: last };
}

const EXTRA_ID = /^x\d{1,9}$/; // extra teamlid zonder Teamleader-account
const LOCAL_ID = /^L\d{1,9}$/; // afspraak die enkel in de cockpit-agenda staat

class AppointmentService {
  constructor({ pool, client, projectsRepo, openPoints = null, agenda = null }) {
    this.pool = pool;
    this.client = client;
    this.projectsRepo = projectsRepo;
    this.openPoints = openPoints;
    // extra teamleden zonder Teamleader-account (stagiairs, Koen, Miel …) via de cockpit-agenda
    this.agenda = agenda;
    this._lookups = null;
  }

  /** Beschrijving + openstaande punten van de klant (zelfde blok als de puntensync, die het dan laat staan). */
  async _withPoints(projectId, base) {
    if (!this.openPoints) return base;
    try {
      const block = await this.openPoints.blockForProject(projectId);
      return block ? `${base}\n\n${block}` : base;
    } catch (e) { return base; }
  }

  async _defaults() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = (r.rows[0] && r.rows[0].value) || {};
    return { activityTypeId: v.activityTypeId || null, userIds: Array.isArray(v.userIds) ? v.userIds : [] };
  }

  async _saveDefaults(d) {
    await this.pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_KEY, JSON.stringify(d)]);
  }

  /** Activiteitstypes + gebruikers voor de popup (1 uur gecachet) en de laatst gebruikte keuze. */
  async options() {
    if (!this._lookups || Date.now() - this._lookups.at > LOOKUP_TTL_MS) {
      const [types, users] = await Promise.all([
        this.client.listAll('activityTypes').catch((e) => { console.warn('[planning] activiteitstypes:', e.message); return []; }),
        this.client.listAll('users').catch((e) => { console.warn('[planning] gebruikers:', e.message); return []; }),
      ]);
      this._lookups = {
        at: Date.now(),
        activityTypes: types.map((t) => ({ id: t.id, name: t.name || t.id })),
        users: users.filter((u) => !u.status || u.status === 'active')
          .map((u) => ({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id }))
          .sort((a, b) => a.name.localeCompare(b.name, 'nl')),
      };
    }
    const def = await this._defaults();
    let activityTypeId = def.activityTypeId && this._lookups.activityTypes.some((t) => t.id === def.activityTypeId) ? def.activityTypeId : null;
    if (!activityTypeId) {
      const guess = this._lookups.activityTypes.find((t) => /uitvoer|install|plaats|werf|montage/i.test(t.name))
        || this._lookups.activityTypes.find((t) => /afspraak|meeting|vergader/i.test(t.name))
        || this._lookups.activityTypes[0];
      activityTypeId = guess ? guess.id : null;
    }
    const extras = await this._extras();
    return { activityTypes: this._lookups.activityTypes, users: [...this._lookups.users, ...extras], activityTypeId, userIds: def.userIds };
  }

  /** Extra teamleden uit de cockpit (id "x<nummer>"); fout of geen agenda -> geen extra's. */
  async _extras() {
    if (!this.agenda) return [];
    try { return (await this.agenda.members()).map((m) => ({ id: m.id, name: m.name, extra: true })); } catch (e) { console.warn('[planning] extra teamleden:', e.message); return []; }
  }

  /** Namen van Teamleader-gebruikers (uit de gecachete lijst), voor Kanban en projectpagina. */
  async _userNames(ids) {
    if (!ids.length) return '';
    let users = (this._lookups && this._lookups.users) || null;
    if (!users) { try { users = (await this.options()).users; } catch (e) { users = []; } }
    if (ids.some((id) => EXTRA_ID.test(id))) users = [...users, ...(await this._extras())];
    return ids.map((id) => (users.find((u) => u.id === id) || {}).name).filter(Boolean).join(', ');
  }

  async get(projectId) {
    const r = await this.pool.query('SELECT * FROM project_appointments WHERE project_id = $1', [projectId]);
    return r.rows[0] || null;
  }

  /** Sluitingsperiode van Ecofinity (Planning → sluitingen) over de gekozen dag(en)? Dan geen afspraak. */
  async _assertNotClosed(slot, allowClosed = false) {
    if (!this.closures || allowClosed === true) return;
    let list = [];
    try { list = await this.closures.list(); } catch (e) { return; }
    const last = slot.endDate || slot.date;
    const hit = list.find((c) => c.from <= last && c.to >= slot.date);
    if (hit) {
      const f = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
      throw Object.assign(fail(409, `Ecofinity is gesloten van ${f(hit.from)} tot en met ${f(hit.to)}${hit.label ? ` (${hit.label})` : ''}. Kies een andere datum, of bevestig dat er toch gewerkt wordt.`), { code: 'closed' });
    }
  }

  async _eventContext(projectId) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) throw fail(404, 'Project niet gevonden.');
    const deal = (await this.pool.query('SELECT customer, title, customer_tl_id, customer_tl_type FROM deals WHERE deal_id = $1', [row.deal_id])).rows[0] || {};
    const links = [];
    if (row.deal_id) links.push({ type: 'deal', id: row.deal_id });
    if (deal.customer_tl_id && ['contact', 'company'].includes(deal.customer_tl_type)) links.push({ type: deal.customer_tl_type, id: deal.customer_tl_id });
    const title = `Uitvoering ${deal.customer || ''} – ${row.project_title || deal.title || ''}`.replace(/\s+/g, ' ').trim().slice(0, 180);
    return { row, links, title, customer: deal.customer || null };
  }

  /**
   * Voorstel (eerste keer of nieuwe datum). Zet/verzet de afspraak in Teamleader (tenzij
   * createEvent === false) en zet de bevestiging terug op "wacht". Een agendafout houdt het
   * voorstel niet tegen; ze wordt teruggegeven.
   */
  async propose(projectId, { date, start, end, endDate, activityTypeId, userIds = [], createEvent = true, author = null, groupId = undefined, allowClosed = false }) {
    const slot = validateSlot({ date, start, end, endDate });
    await this._assertNotClosed(slot, allowClosed);
    const group = typeof groupId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(groupId) ? groupId : null;
    const current = await this.get(projectId);
    let users = (Array.isArray(userIds) ? userIds : []).map(String).filter((id) => /^[A-Za-z0-9-]{1,64}$/.test(id)).slice(0, 15);
    // niets gekozen bij een nieuwe datum: dezelfde mensen als bij het vorige voorstel
    if (!users.length && current && Array.isArray(current.user_ids)) users = current.user_ids;
    // de afspraak hoort in de agenda van wie de werken uitvoert, niet in die van de Teamleader-koppeling
    if (createEvent !== false && !users.length) throw fail(400, 'Kies voor wie de uitvoering ingepland wordt (technieker of team).');
    const ctx = await this._eventContext(projectId);
    const names = await this._userNames(users);
    let event = null;
    let eventId = current ? current.event_id : null;
    // staat er al een afspraak in de agenda (agendasync)? die koppelen: zonder vinkje blijft ze zoals ze is,
    // met vinkje wordt ze verzet (geen tweede afspraak)
    if (!eventId) {
      const inst = (await this.pool.query('SELECT event_id FROM project_installations WHERE project_id = $1', [projectId]).catch(() => ({ rows: [] }))).rows[0];
      if (inst && inst.event_id) eventId = inst.event_id;
    }
    const tlUsers = users.filter((id) => !EXTRA_ID.test(id));
    const extraUsers = users.filter((id) => EXTRA_ID.test(id));
    if (extraUsers.length && !this.agenda) throw fail(400, 'Extra teamleden kunnen hier niet ingepland worden.');
    if (createEvent !== false && this.agenda) {
      // verlof en vaste werkdagen (bv. Koen enkel ma-wo) blokkeren de planning
      const { validateEventInput } = require('./agendaService');
      const chk = validateEventInput({ title: ctx.title, date: slot.date, endDate: slot.endDate || slot.date, start: slot.start, end: slot.end, userIds: users }, { requireType: false });
      await this.agenda._assertNoLeave(chk, eventId);
    }
    if (createEvent !== false && (!tlUsers.length || LOCAL_ID.test(eventId || ''))) {
      // enkel extra teamleden, of een afspraak die nu enkel in de cockpit staat: via de cockpit-agenda
      // (die verhuist ze naar Teamleader zodra er een Teamleader-gebruiker bij komt, en omgekeerd)
      const cust = ctx.links.find((l) => l.type === 'contact' || l.type === 'company');
      const deal = ctx.links.find((l) => l.type === 'deal');
      const body = {
        kind: 'afspraak', title: ctx.title + PROPOSAL_TAG,
        description: await this._withPoints(projectId, DESC_PROPOSED + multiDayNote(slot)),
        date: slot.date, endDate: slot.endDate || slot.date, start: slot.start, end: slot.end, userIds: users,
        activityTypeId: activityTypeId || (await this._defaults()).activityTypeId || null,
        customer: cust ? { type: cust.type, id: cust.id, name: ctx.customer || null } : null, dealId: deal ? deal.id : null,
      };
      try {
        const r = eventId ? await this.agenda.update(eventId, body, author) : await this.agenda.create(body, author);
        event = eventId ? { updated: true, id: r.id } : { created: true, id: r.id };
        eventId = r.id;
        if (event.updated && r.id !== current.event_id) {
          await this.pool.query('UPDATE project_appointments SET event_id = $2 WHERE project_id = $1', [projectId, eventId]).catch(() => {});
          await this.pool.query('UPDATE project_installations SET event_id = $2 WHERE project_id = $1', [projectId, eventId]).catch(() => {});
        }
      } catch (err) {
        if (err.status === 409) throw err;
        console.error('[planning] afspraak in de agenda mislukt:', err.message);
        event = { error: err.message };
      }
      await this._saveDefaults({ activityTypeId: activityTypeId || (await this._defaults()).activityTypeId, userIds: users });
    } else if (createEvent !== false) {
      const body = {
        title: ctx.title + PROPOSAL_TAG,
        description: await this._withPoints(projectId, DESC_PROPOSED + multiDayNote(slot)),
        starts_at: brusselsToUtc(slot.date, slot.start),
        ends_at: brusselsToUtc(slot.endDate || slot.date, slot.end),
        attendees: tlUsers.map((id) => ({ type: 'user', id })),
        links: ctx.links,
      };
      try {
        if (eventId) {
          await this.client.call('events.update', { id: eventId, ...body });
          event = { updated: true, id: eventId };
        } else {
          if (!activityTypeId) throw new Error('geen activiteitstype gekozen');
          const r = await this.client.call('events.create', { ...body, activity_type_id: String(activityTypeId) });
          eventId = (r && r.data && r.data.id) || null;
          event = { created: true, id: eventId };
          await require('./agendaService').enforceAttendees(this.client, eventId, tlUsers);
        }
      } catch (err) {
        console.error('[planning] afspraak in Teamleader mislukt:', err.message);
        event = { error: err.message };
      }
      if (this.agenda && eventId && !(event && event.error)) {
        try { await this.agenda._setExtras(eventId, extraUsers.map((id) => Number(id.slice(1)))); this.agenda.invalidate(); } catch (e) { console.warn('[planning] extra teamleden koppelen:', e.message); }
      }
      await this._saveDefaults({ activityTypeId: activityTypeId || (await this._defaults()).activityTypeId, userIds: users });
    }
    await this.pool.query(
      `INSERT INTO project_appointments (project_id, install_date, start_time, end_time, event_id, proposed_at, proposed_by, proposal_count, confirmed_at, confirmed_by, user_ids, user_names, end_date)
       VALUES ($1,$2,$3,$4,$5, now(), $6, 1, NULL, NULL, $7, $8, $9)
       ON CONFLICT (project_id) DO UPDATE SET install_date = EXCLUDED.install_date, start_time = EXCLUDED.start_time, end_date = EXCLUDED.end_date,
         user_ids = EXCLUDED.user_ids, user_names = EXCLUDED.user_names,
         reply_at = NULL, reply_from = NULL, reply_text = NULL, reply_status = NULL,
         end_time = EXCLUDED.end_time, event_id = COALESCE(EXCLUDED.event_id, project_appointments.event_id),
         proposed_at = now(), proposed_by = EXCLUDED.proposed_by, proposal_count = project_appointments.proposal_count + 1,
         confirmed_at = NULL, confirmed_by = NULL`,
      [projectId, slot.date, slot.start, slot.end, eventId, author, users, names || null, slot.endDate]);
    // groep: enkel bij een gezamenlijk voorstel (groupId); een apart nieuw voorstel haalt het project uit de groep
    if (groupId !== undefined) {
      await this.pool.query('UPDATE project_appointments SET group_id = $2 WHERE project_id = $1', [projectId, group]).catch((e) => console.warn('[planning] groep:', e.message));
    }
    // meteen zichtbaar op Kanban/planning; de agendasync bevestigt dit later vanuit Teamleader
    await this.pool.query(
      `INSERT INTO project_installations (project_id, install_date, start_time, end_time, event_id, event_title, team_label, synced_at, end_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now(), $8)
       ON CONFLICT (project_id) DO UPDATE SET install_date = EXCLUDED.install_date, start_time = EXCLUDED.start_time, end_date = EXCLUDED.end_date,
         end_time = EXCLUDED.end_time, event_id = COALESCE(EXCLUDED.event_id, project_installations.event_id),
         event_title = COALESCE(EXCLUDED.event_title, project_installations.event_title), team_label = COALESCE(EXCLUDED.team_label, project_installations.team_label), synced_at = now()`,
      [projectId, slot.date, slot.start, slot.end, eventId, createEvent === false ? null : ctx.title + PROPOSAL_TAG, names || null, slot.endDate]).catch((e) => console.warn('[planning] installatie bijwerken:', e.message));
    console.log(`[planning] ${projectId}: voorstel ${slot.date}${slot.endDate ? ` t/m ${slot.endDate}` : ''} ${slot.start}-${slot.end} (${author || 'onbekend'})${event && event.error ? ` · agenda: ${event.error}` : ''}`);
    return { ok: true, slot, event };
  }

  /**
   * Werf loopt nog ("In uitvoering"): vervolgafspraak in de Planning (Teamleader-agenda van de gekozen
   * mensen, gekoppeld aan deal en klant). Geen klantmail, geen bevestiging nodig; verzetten gebeurt
   * gewoon in de Planning. De installatiesync pikt ze op als eerstvolgende uitvoeringsdag van het project.
   */
  async scheduleFollowUp(projectId, { date, endDate, start, end, activityTypeId, userIds = [], author = null, allowClosed = false }) {
    const slot = validateSlot({ date, start, end, endDate });
    await this._assertNotClosed(slot, allowClosed);
    const current = await this.get(projectId);
    let users = (Array.isArray(userIds) ? userIds : []).map(String).filter((id) => /^[A-Za-z0-9-]{1,64}$/.test(id)).slice(0, 15);
    if (!users.length && current && Array.isArray(current.user_ids)) users = current.user_ids;
    if (!users.length) throw fail(400, 'Kies wie verder werkt op de werf (technieker of team).');
    const ctx = await this._eventContext(projectId);
    const cust = ctx.links.find((l) => l.type === 'contact' || l.type === 'company');
    const deal = ctx.links.find((l) => l.type === 'deal');
    const typeId = activityTypeId || (await this._defaults()).activityTypeId || null;
    const description = await this._withPoints(projectId, `Vervolg van de werken (project "In uitvoering").${multiDayNote(slot)}`);
    const title = `${ctx.title} (vervolg)`.slice(0, 180);
    let id;
    if (this.agenda) {
      const r = await this.agenda.create({
        kind: 'afspraak', title, description, date: slot.date, endDate: slot.endDate || slot.date, start: slot.start, end: slot.end, userIds: users,
        activityTypeId: typeId, customer: cust ? { type: cust.type, id: cust.id, name: ctx.customer || null } : null, dealId: deal ? deal.id : null,
      }, author);
      id = r.id;
    } else {
      if (users.some((u) => EXTRA_ID.test(u))) throw fail(400, 'Extra teamleden kunnen hier niet ingepland worden.');
      if (!typeId) throw fail(400, 'Geen soort afspraak gekozen.');
      const r = await this.client.call('events.create', {
        title, description, activity_type_id: String(typeId), links: ctx.links,
        starts_at: brusselsToUtc(slot.date, slot.start), ends_at: brusselsToUtc(slot.endDate || slot.date, slot.end),
        attendees: users.map((u) => ({ type: 'user', id: u })),
      });
      id = (r && r.data && r.data.id) || null;
      await require('./agendaService').enforceAttendees(this.client, id, users);
    }
    // meteen zichtbaar op de kaart; de agendasync houdt dit daarna bij (ook als de afspraak verzet wordt)
    await this.pool.query(
      `INSERT INTO project_installations (project_id, install_date, start_time, end_time, event_id, event_title, synced_at, end_date)
       VALUES ($1,$2,$3,$4,$5,$6, now(), $7)
       ON CONFLICT (project_id) DO UPDATE SET install_date = EXCLUDED.install_date, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
         end_date = EXCLUDED.end_date, event_id = EXCLUDED.event_id, event_title = EXCLUDED.event_title, synced_at = now()`,
      [projectId, slot.date, slot.start, slot.end, id, title, slot.endDate]).catch((e) => console.warn('[planning] installatie bijwerken:', e.message));
    console.log(`[planning] ${projectId}: vervolgafspraak ${slot.date}${slot.endDate ? ` t/m ${slot.endDate}` : ''} ${slot.start}-${slot.end} (${author || 'onbekend'})`);
    return { ok: true, id, slot };
  }

  /**
   * Enkel het team wijzigen (zelfde datum): agenda bijwerken, status (bevestigd / voorstel, antwoord klant)
   * blijft zoals ze was. Geen mail naar de klant.
   */
  async changeTeam(projectId, { userIds = [], author = null }) {
    const ap = await this.get(projectId);
    if (!ap || !ap.install_date) throw fail(409, 'Er is nog geen uitvoeringsafspraak voor dit project.');
    const users = (Array.isArray(userIds) ? userIds : []).map(String).filter((id) => /^[A-Za-z0-9-]{1,64}$/.test(id));
    if (!users.length) throw fail(400, 'Kies minstens één persoon.');
    const v = appointmentView(ap);
    const res = await this.propose(projectId, { date: v.date, endDate: v.endDate, start: v.start || '08:00', end: v.end || '16:00', userIds: users, author });
    if (ap.confirmed_at) {
      await this.setConfirmed(projectId, { confirmed: true, author: ap.confirmed_by || author, cascade: false });
      await this.pool.query('UPDATE project_installations SET event_title = replace(event_title, $2, \'\') WHERE project_id = $1', [projectId, PROPOSAL_TAG]).catch(() => {});
    }
    // status van vóór de wijziging terugzetten
    await this.pool.query(
      `UPDATE project_appointments SET proposed_at = $2, proposed_by = $3, proposal_count = $4, confirmed_at = $5, confirmed_by = $6,
         reply_at = $7, reply_from = $8, reply_text = $9, reply_status = $10 WHERE project_id = $1`,
      [projectId, ap.proposed_at || null, ap.proposed_by || null, Number(ap.proposal_count) || 0, ap.confirmed_at || null, ap.confirmed_by || null,
        ap.reply_at || null, ap.reply_from || null, ap.reply_text || null, ap.reply_status || null]);
    console.log(`[planning] ${projectId}: team gewijzigd (${author || 'onbekend'})`);
    return { ok: true, event: res.event };
  }

  /** Klant heeft bevestigd (of bevestiging intrekken). */
  async setConfirmed(projectId, { confirmed = true, author = null, cascade = true }) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) throw fail(404, 'Project niet gevonden.');
    let ap = await this.get(projectId);
    if (!ap) {
      // ouder project (ingepland vóór deze functie): afspraak uit de agendasync overnemen
      const inst = (await this.pool.query('SELECT install_date, start_time, end_time, event_id FROM project_installations WHERE project_id = $1', [projectId])).rows[0];
      if (!inst || !inst.install_date) throw fail(409, 'Er is nog geen uitvoeringsdatum voor dit project.');
      await this.pool.query(
        `INSERT INTO project_appointments (project_id, install_date, start_time, end_time, event_id, proposed_at, proposed_by, proposal_count)
         VALUES ($1,$2,$3,$4,$5, NULL, NULL, 0) ON CONFLICT (project_id) DO NOTHING`,
        [projectId, inst.install_date, inst.start_time, inst.end_time, inst.event_id || null]);
      ap = await this.get(projectId);
    }
    await this.pool.query(
      'UPDATE project_appointments SET confirmed_at = $2, confirmed_by = $3 WHERE project_id = $1',
      [projectId, confirmed ? new Date().toISOString() : null, confirmed ? author : null]);
    // titel + beschrijving in Teamleader: "(voorstel)"/"wacht op bevestiging" weg na bevestiging, terug bij intrekken
    let event = null;
    if (ap.event_id && LOCAL_ID.test(ap.event_id)) {
      // afspraak staat enkel in de cockpit-agenda (enkel extra teamleden)
      try {
        const ctx = await this._eventContext(projectId);
        await this.pool.query('UPDATE agenda_local_events SET title = $2, description = $3, updated_at = now() WHERE id = $1',
          [Number(ap.event_id.slice(1)), ctx.title + (confirmed ? '' : PROPOSAL_TAG), confirmed ? confirmedDescription(author) : DESC_PROPOSED]);
        if (this.agenda) this.agenda.invalidate();
        event = { updated: true };
      } catch (err) { event = { error: err.message }; console.warn('[planning] titel afspraak bijwerken:', err.message); }
    } else if (ap.event_id) {
      try {
        const ctx = await this._eventContext(projectId);
        await this.client.call('events.update', {
          id: ap.event_id,
          title: ctx.title + (confirmed ? '' : PROPOSAL_TAG),
          description: await this._withPoints(projectId, (confirmed ? confirmedDescription(author) : DESC_PROPOSED)
            + multiDayNote({ date: ap.install_date && String(ap.install_date instanceof Date ? ap.install_date.toISOString() : ap.install_date).slice(0, 10), endDate: ap.end_date && String(ap.end_date instanceof Date ? ap.end_date.toISOString() : ap.end_date).slice(0, 10), start: ap.start_time && String(ap.start_time).slice(0, 5), end: ap.end_time && String(ap.end_time).slice(0, 5) })),
        });
        event = { updated: true };
      } catch (err) { event = { error: err.message }; console.warn('[planning] titel afspraak bijwerken:', err.message); }
    }
    console.log(`[planning] ${projectId}: ${confirmed ? 'bevestigd door klant' : 'bevestiging ingetrokken'} (${author || 'onbekend'})`);
    // samen voorgesteld met andere projecten van dezelfde klant: de rest van de groep volgt
    if (cascade && ap.group_id) {
      const others = (await this.pool.query(
        `SELECT a.project_id FROM project_appointments a JOIN projects p ON p.project_id = a.project_id
         WHERE a.group_id = $1 AND a.project_id <> $2 AND p.current_phase_code = '05' AND NOT COALESCE(p.closed, false)
           AND (a.confirmed_at IS NULL) = $3`,
        [ap.group_id, projectId, !!confirmed]).catch((e) => { console.warn('[planning] groep opzoeken:', e.message); return { rows: [] }; })).rows;
      for (const o of others) {
        // eslint-disable-next-line no-await-in-loop
        try { await this.setConfirmed(o.project_id, { confirmed, author, cascade: false }); } catch (e) { console.warn(`[planning] groep ${o.project_id}:`, e.message); }
      }
    }
    return { ok: true, confirmed, event };
  }
}

/** Voor de projectweergave. */
function appointmentView(r) {
  if (!r) return null;
  const d = (x) => (x ? (x instanceof Date ? x.toISOString().slice(0, 10) : String(x).slice(0, 10)) : null);
  const t = (x) => (x ? String(x).slice(0, 5) : null);
  return {
    date: d(r.install_date), endDate: d(r.end_date), start: t(r.start_time), end: t(r.end_time),
    proposedAt: r.proposed_at || null, proposedBy: r.proposed_by || null, proposalCount: Number(r.proposal_count) || 0,
    confirmedAt: r.confirmed_at || null, confirmedBy: r.confirmed_by || null,
    userIds: Array.isArray(r.user_ids) ? r.user_ids : [], users: r.user_names || null, groupId: r.group_id || null,
    // antwoord van de klant (gelezen uit de infobox)
    reply: r.reply_at ? { at: r.reply_at, from: r.reply_from || null, text: r.reply_text || '', status: r.reply_status || null, review: /^review/.test(String(r.reply_status || '')) } : null,
  };
}

module.exports = { AppointmentService, brusselsToUtc, validateSlot, appointmentView, multiDayNote };
