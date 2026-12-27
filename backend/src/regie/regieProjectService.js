/**
 * Regieproject aanmaken vanuit "Uren toe te wijzen" (Marge per project): uren die bij geen enkele offerte horen.
 * Het project bestaat enkel in de cockpit, staat volledig in regie, en de gekozen uren hangen er meteen aan.
 * De besteldatum is de dag van de eerste gekozen registratie. Zulke projecten krijgen geen bestelnummer:
 * de volgorde van de echte bestellingen verandert er niet door.
 */
const { isRegieDeal, newRegieDealId } = require('./regieDeal');
const { cleanState } = require('./regieService');

const fail = (status, message) => Object.assign(new Error(message), { status });
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SCHEME = '100% na plaatsing'; // één eindfactuur na de werken
// klaar = Uitvoering afgewerkt (te factureren), bezig = In uitvoering
const STAGES = { klaar: ['01', '02', '03', '04', '05'], bezig: ['01', '02', '03', '04'] };

class RegieProjectService {
  constructor({ pool, projectsRepo, syncEngine }) { Object.assign(this, { pool, projectsRepo, syncEngine }); }

  async create({ customerId, entryIds, title, vat, stage } = {}, author = null) {
    const ids = [...new Set((Array.isArray(entryIds) ? entryIds : []).map(String))];
    if (!ID_RE.test(String(customerId || '')) || !ids.every((x) => ID_RE.test(x))) throw fail(400, 'Ongeldige gegevens.');
    if (!ids.length) throw fail(400, 'Kies minstens één registratie.');
    if (ids.length > 1000) throw fail(400, 'Te veel registraties in één keer.');
    const name = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 150);
    if (!name) throw fail(400, 'Geef het project een naam.');
    if (![0.06, 0.21].includes(Number(vat))) throw fail(400, 'Kies het btw-tarief.');
    if (!Object.hasOwn(STAGES, stage)) throw fail(400, 'Kies of het werk klaar is.');

    const dealId = newRegieDealId(); const projectId = `ck-${dealId}`;
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const rows = (await c.query(`SELECT id, started_on::text AS day, refs FROM time_entries
        WHERE id = ANY($1::text[]) AND customer_id = $2 AND project_id IS NULL AND manual_project_id IS NULL FOR UPDATE`, [ids, customerId])).rows;
      if (rows.length !== ids.length) throw fail(409, 'Een deel van deze uren is intussen al toegewezen. Vernieuw de pagina en probeer opnieuw.');
      const known = (await c.query(`SELECT customer, customer_tl_id, customer_tl_type FROM deals WHERE customer_id = $1 OR customer_tl_id = $1
        ORDER BY (customer_tl_id = $1 AND customer_tl_type IS NOT NULL) DESC NULLS LAST, deal_closed_at DESC LIMIT 1`, [customerId])).rows[0];
      if (!known) throw fail(404, 'Klant niet gevonden in de cockpit.');
      const ref = rows.flatMap((r) => (typeof r.refs === 'string' ? JSON.parse(r.refs) : r.refs || [])).find((x) => x.id === customerId && ['contact', 'company'].includes(x.type));
      const type = ref ? ref.type : known.customer_tl_id === customerId && known.customer_tl_type ? known.customer_tl_type : 'contact';
      const first = rows.map((r) => r.day).filter(Boolean).sort()[0]; if (!first) throw fail(409, 'De registraties hebben geen datum.');

      await c.query(`INSERT INTO deals (deal_id, customer, title, deal_closed_at, has_linked_project, customer_id, customer_tl_id, customer_tl_type)
        VALUES ($1,$2,$3,$4::date,TRUE,$5,$5,$6)`, [dealId, known.customer, name, first, customerId, type]);
      await c.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, cockpit_managed, local_only, billing_scheme, created_in_cockpit_at, synced_at)
        VALUES ($1,$2,$3,$4,FALSE,TRUE,TRUE,$5, now(), now())`, [projectId, dealId, name, stage === 'klaar' ? '06' : '05', SCHEME]);
      for (const code of STAGES[stage]) await c.query('INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3)', [projectId, code, author]); // eslint-disable-line no-await-in-loop
      await c.query('INSERT INTO project_regie (project_id, data, updated_by) VALUES ($1,$2,$3)', [projectId, JSON.stringify(cleanState({ mode: 'volledig', vat: Number(vat) })), author]);
      await c.query('UPDATE time_entries SET manual_project_id = $2 WHERE id = ANY($1::text[])', [ids, projectId]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }

    try {
      await this.syncEngine.saveProjectSnapshot(dealId, { id: projectId, title: name, phases: [] }, null, { localOnly: true });
      if (stage === 'bezig') await this.projectsRepo.setCockpitPhase(projectId, '05b', author, true); // geen vervolgafspraak vereist
    } catch (e) { await this.remove(projectId).catch((x) => console.error('[regie] opruimen mislukt:', x.message)); throw e; }
    console.log(`[regie] project ${projectId} aangemaakt met ${ids.length} registratie(s) (${author || 'onbekend'})`);
    return { projectId, dealId, title: name, assigned: ids.length };
  }

  /** Regieproject weg: de uren komen terug bij "toe te wijzen". Geeft false als het geen regieproject is. */
  async remove(projectId) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const row = (await c.query('SELECT deal_id FROM projects WHERE project_id = $1 FOR UPDATE', [projectId])).rows[0];
      if (!row || !isRegieDeal(row.deal_id)) { await c.query('ROLLBACK'); return false; }
      await c.query('UPDATE time_entries SET ambiguous = TRUE, manual_project_id = NULL, project_id = NULL WHERE manual_project_id = $1 OR (manual_project_id IS NULL AND project_id = $1)', [projectId]);
      await c.query('DELETE FROM project_regie WHERE project_id = $1', [projectId]);
      await c.query('DELETE FROM local_phase_done WHERE project_id = $1', [projectId]);
      await c.query('DELETE FROM deals WHERE deal_id = $1', [row.deal_id]); // project en fasen gaan mee (cascade)
      await c.query('COMMIT'); return true;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
}

module.exports = { RegieProjectService };
