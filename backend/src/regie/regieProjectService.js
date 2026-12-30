/**
 * Regieproject aanmaken vanuit "Uren toe te wijzen" (Marge per project), "Zonder project" (Werkbonnen & verslagen) of een
 * afspraak in de Planning: werk dat bij geen enkele offerte hoort.
 * Het project bestaat enkel in de cockpit en staat volledig in regie; de uren worden daarna toegewezen.
 * De besteldatum is de dag van de eerste uren. Zulke projecten krijgen geen bestelnummer:
 * de volgorde van de echte bestellingen verandert er niet door.
 */
const { isRegieDeal, newRegieDealId } = require('./regieDeal');
const { cleanState } = require('./regieService');
const { cleanTariffs, getTariffs } = require('./tariffs');

const fail = (status, message) => Object.assign(new Error(message), { status });
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SCHEME = '100% na plaatsing'; // één eindfactuur na de werken
// klaar = Uitvoering afgewerkt (te factureren), bezig = In uitvoering, gepland = Uitvoering ingepland
const STAGES = { gepland: ['01', '02', '03', '04'], klaar: ['01', '02', '03', '04', '05'], bezig: ['01', '02', '03', '04'] };
// project voor een bestaande deal: kan ook al volledig achter de rug zijn
const DEAL_STAGES = { klaar: STAGES.klaar, bezig: STAGES.bezig, dicht: ['01', '02', '03', '04', '05', '06', '07'] };

class RegieProjectService {
  constructor({ pool, projectsRepo, syncEngine, client = null }) { Object.assign(this, { pool, projectsRepo, syncEngine, client }); }

  /** Enkel het project: de uren wijst de gebruiker daarna toe in de keuzelijst. */
  async create({ customerId, customer = null, title, vat, stage, ticketId = null, day = null, rates = null } = {}, author = null) {
    if (!ID_RE.test(String(customerId || ''))) throw fail(400, 'Ongeldige klant.');
    const name = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 150);
    if (!name) throw fail(400, 'Geef het project een naam.');
    if (![0.06, 0.21].includes(Number(vat))) throw fail(400, 'Kies het btw-tarief.');
    if (!Object.hasOwn(STAGES, stage)) throw fail(400, 'Kies of het werk klaar is.');
    const tid = ticketId == null || ticketId === '' ? null : Number(ticketId);
    if (tid !== null && !(Number.isInteger(tid) && tid > 0)) throw fail(400, 'Ongeldig ticket.');

    if (rates) cleanTariffs(rates); // fout tarief: niets aanmaken
    const dealId = newRegieDealId(); const projectId = `ck-${dealId}`;
    const tariffs = cleanTariffs(rates || {}, await getTariffs(this.pool));
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      if (tid && !(await c.query('SELECT 1 FROM tickets WHERE id = $1 AND customer_id = $2 AND merged_into_id IS NULL', [tid, customerId])).rows.length) throw fail(400, 'Dit ticket is niet van deze klant.');
      let known = (await c.query(`SELECT customer, customer_tl_id, customer_tl_type FROM deals WHERE customer_id = $1 OR customer_tl_id = $1
        ORDER BY (customer_tl_id = $1 AND customer_tl_type IS NOT NULL) DESC NULLS LAST, deal_closed_at DESC LIMIT 1`, [customerId])).rows[0];
      if (!known) { // klant zonder eerdere bestelling: naam uit Teamleader
        const t = customer && ['contact', 'company'].includes(customer.type) ? customer.type : 'contact';
        const x = this.client ? ((await this.client.call(t === 'company' ? 'companies.info' : 'contacts.info', { id: customerId }).catch(() => null)) || {}).data : null;
        const nm = x && (x.name || [x.first_name, x.last_name].filter(Boolean).join(' '));
        if (!nm) throw fail(404, 'Klant niet gevonden in Teamleader.');
        known = { customer: nm, customer_tl_id: customerId, customer_tl_type: t };
      }
      const refs = (await c.query('SELECT refs FROM time_entries WHERE customer_id = $1 AND refs IS NOT NULL LIMIT 20', [customerId])).rows;
      const ref = refs.flatMap((r) => (typeof r.refs === 'string' ? JSON.parse(r.refs) : r.refs || [])).find((x) => x.id === customerId && ['contact', 'company'].includes(x.type));
      const type = ref ? ref.type : customer && ['contact', 'company'].includes(customer.type) ? customer.type : known.customer_tl_id === customerId && known.customer_tl_type ? known.customer_tl_type : 'contact';

      // datum: de oudste nog toe te wijzen uren; wordt de dag van de eerste uren zodra er uren op staan
      await c.query(`INSERT INTO deals (deal_id, customer, title, deal_closed_at, has_linked_project, customer_id, customer_tl_id, customer_tl_type)
        VALUES ($1,$2,$3, COALESCE((SELECT min(started_on) FROM time_entries WHERE $6::boolean AND customer_id = $4 AND project_id IS NULL AND manual_project_id IS NULL AND ambiguous), LEAST($7::date, CURRENT_DATE)), TRUE,$4,$4,$5)`, // afspraak uit het verleden: de datum van het werk, anders vindt het project zijn eigen afspraak niet
        [dealId, known.customer, name, customerId, type, stage !== 'gepland', /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? day : null]);
      await c.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, cockpit_managed, local_only, billing_scheme, created_in_cockpit_at, synced_at, ticket_id)
        VALUES ($1,$2,$3,$4,FALSE,TRUE,TRUE,$5, now(), now(), $6)`, [projectId, dealId, name, stage === 'klaar' ? '06' : '05', SCHEME, tid]);
      if (tid) await c.query("INSERT INTO ticket_messages (ticket_id, kind, party, body, author) VALUES ($1,'system','intern',$2,$3)", [tid, `Regieproject "${name}" gekoppeld${author ? ` door ${author}` : ''} (wordt samen met dit ticket gefactureerd).`, author]);
      for (const code of STAGES[stage]) await c.query('INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3)', [projectId, code, author]); // eslint-disable-line no-await-in-loop
      // tarieven van vandaag op het project bewaren (een latere wijziging in Instellingen verandert dit project niet)
      await c.query('INSERT INTO project_regie (project_id, data, updated_by) VALUES ($1,$2,$3)', [projectId, JSON.stringify(cleanState({ mode: 'volledig', vat: Number(vat), ...tariffs })), author]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }

    try {
      await this.syncEngine.saveProjectSnapshot(dealId, { id: projectId, title: name, phases: [] }, null, { localOnly: true });
      if (stage === 'bezig') await this.projectsRepo.setCockpitPhase(projectId, '05b', author, true); // geen vervolgafspraak vereist
    } catch (e) { await this.remove(projectId).catch((x) => console.error('[regie] opruimen mislukt:', x.message)); throw e; }
    console.log(`[regie] project ${projectId} aangemaakt (${author || 'onbekend'})`);
    return { projectId, dealId, title: name };
  }

  /** Facturatieschema uit het dealveld of de aanvaarde offerte; twijfel of fout -> null (te bevestigen op de projectpagina). */
  async _scheme(dealId) {
    try {
      const { resolveProjectScheme, pickAcceptedQuotation } = require('../billing/billingPlan');
      const deal = (await this.client.call('deals.info', { id: dealId })).data; const quotations = [];
      for (const ref of deal.quotations || []) quotations.push((await this.client.call('quotations.info', { id: ref.id })).data); // eslint-disable-line no-await-in-loop
      return resolveProjectScheme(deal, pickAcceptedQuotation(quotations)).scheme || null;
    } catch (e) { console.warn(`[projecten] facturatieschema van deal ${dealId}: ${e.message}`); return null; }
  }

  /** Gewonnen deal waarvoor nooit een project gemaakt werd: cockpit-project, uren daarna toe te wijzen. */
  async createForDeal({ customerId, dealId, stage } = {}, author = null) {
    if (![customerId, dealId].every((x) => ID_RE.test(String(x || ''))) || isRegieDeal(dealId)) throw fail(400, 'Ongeldige gegevens.');
    if (!Object.hasOwn(DEAL_STAGES, stage)) throw fail(400, 'Kies hoe ver het project staat.');
    const scheme = await this._scheme(dealId); const projectId = `ck-${dealId}`; let title; let skipped;
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const deal = (await c.query('SELECT title, customer_id, reopened_at FROM deals WHERE deal_id = $1 FOR UPDATE', [dealId])).rows[0];
      if (!deal || deal.customer_id !== customerId) throw fail(400, 'Deze deal hoort niet bij die klant.');
      if (deal.reopened_at) throw fail(409, 'Deze deal staat in Teamleader niet meer op gewonnen.');
      if ((await c.query('SELECT 1 FROM projects WHERE deal_id = $1', [dealId])).rows.length) throw fail(409, 'Voor deze deal bestaat intussen een project. Vernieuw de pagina.');
      title = deal.title || 'Project';
      await c.query(`INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, cockpit_managed, local_only, billing_scheme, created_in_cockpit_at, synced_at)
        VALUES ($1,$2,$3,'01',FALSE,TRUE,TRUE,$4, now(), now())`, [projectId, dealId, title, scheme]);
      await c.query('UPDATE deals SET has_linked_project = TRUE WHERE deal_id = $1', [dealId]);
      skipped = (await c.query('DELETE FROM deal_no_project WHERE deal_id = $1 RETURNING author', [dealId])).rows[0];
      for (const code of DEAL_STAGES[stage]) await c.query('INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [projectId, code, author]); // eslint-disable-line no-await-in-loop
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    try {
      await this.syncEngine.saveProjectSnapshot(dealId, { id: projectId, title, phases: [] }, null, { localOnly: true });
      if (stage === 'bezig') await this.projectsRepo.setCockpitPhase(projectId, '05b', author, true);
    } catch (e) {
      await this.projectsRepo.deleteLocalProject(projectId, author).then(() => (skipped ? null : this.pool.query('DELETE FROM deal_no_project WHERE deal_id = $1', [dealId]))).catch((x) => console.error('[projecten] opruimen mislukt:', x.message));
      throw e;
    }
    console.log(`[projecten] ${projectId} aangemaakt vanuit de uren, schema ${scheme || 'te bevestigen'} (${author || 'onbekend'})`);
    return { projectId, dealId, title, scheme };
  }

  /** Regieproject weg: de uren komen terug bij "toe te wijzen". Geeft false als het geen regieproject is. */
  async remove(projectId) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const row = (await c.query('SELECT deal_id FROM projects WHERE project_id = $1 FOR UPDATE', [projectId])).rows[0];
      if (!row || !isRegieDeal(row.deal_id)) { await c.query('ROLLBACK'); return false; }
      await c.query('UPDATE time_entries SET ambiguous = TRUE, manual_project_id = NULL, project_id = NULL WHERE manual_project_id = $1 OR (manual_project_id IS NULL AND project_id = $1)', [projectId]);
      await c.query('UPDATE work_orders SET project_id = NULL, deal_id = NULL WHERE project_id = $1', [projectId]);
      await c.query('DELETE FROM project_regie WHERE project_id = $1', [projectId]);
      await c.query('DELETE FROM local_phase_done WHERE project_id = $1', [projectId]);
      await c.query('DELETE FROM deals WHERE deal_id = $1', [row.deal_id]); // project en fasen gaan mee (cascade)
      await c.query('COMMIT'); return true;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
}

module.exports = { RegieProjectService };
