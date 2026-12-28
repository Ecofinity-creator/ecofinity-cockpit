/**
 * Koppeling afspraak -> project die niet in Teamleader kan staan (tabel agenda_event_project):
 * een regieproject bestaat enkel in de cockpit, dus Teamleader kent zijn deal niet. Ook een afspraak waarvan
 * de werkbon achteraf aan een project toegewezen werd, onthoudt dat hier.
 * q = (sql, params) => Promise<{rows}>.
 */
/** Zet dealId (en regie) op de agenda-items. De koppeling in de cockpit gaat voor op die uit Teamleader. */
async function applyEventProjects(q, items) {
  const list = (items || []).filter((x) => x && x.id);
  if (!list.length) return items;
  const rows = await q('SELECT event_id, deal_id FROM agenda_event_project WHERE event_id = ANY($1)', [list.map((x) => String(x.id))]).then((r) => r.rows).catch(() => []);
  const by = new Map(rows.map((r) => [r.event_id, r.deal_id]));
  for (const it of list) { const d = by.get(String(it.id)); if (d) it.dealId = d; }
  return items;
}

/** dealId null = koppeling weg. */
async function setEventProject(q, eventId, dealId, author = null) {
  if (!eventId) return;
  if (!dealId) { await q('DELETE FROM agenda_event_project WHERE event_id = $1', [String(eventId)]); return; }
  await q(`INSERT INTO agenda_event_project (event_id, deal_id, set_by) VALUES ($1,$2,$3)
    ON CONFLICT (event_id) DO UPDATE SET deal_id = EXCLUDED.deal_id, set_by = EXCLUDED.set_by, set_at = now()`, [String(eventId), dealId, author]);
}

/** Teamleader-afspraken (events.list) met de cockpitkoppeling als deal-link, voor wie met links werkt. */
async function linkRawEvents(q, events) {
  const rows = await q('SELECT event_id, deal_id FROM agenda_event_project', []).then((r) => r.rows).catch(() => []);
  if (!rows.length) return events;
  const by = new Map(rows.map((r) => [r.event_id, r.deal_id]));
  return events.map((e) => (by.has(e.id) ? { ...e, links: [...(e.links || []).filter((l) => l.type !== 'deal'), { type: 'deal', id: by.get(e.id) }] } : e));
}

module.exports = { applyEventProjects, setEventProject, linkRawEvents };
