const { PHASES } = require('../../phases/phaseModel');
const { isRegieDeal } = require('../../regie/regieDeal');
const { RegieProjectService } = require('../../regie/regieProjectService');

class ProjectsRepo {
  constructor(pool) {
    this.pool = pool;
  }

  async markDealWithoutProject(dealId) {
    // een cockpit-project (local_only) blijft altijd bestaan: dat bestaat niet in Teamleader
    const del = await this.pool.query(`DELETE FROM projects WHERE deal_id = $1 AND NOT local_only`, [dealId]);
    const local = (await this.pool.query(`SELECT 1 FROM projects WHERE deal_id = $1 AND local_only`, [dealId])).rows.length > 0;
    if (!local) await this.pool.query(`UPDATE deals SET has_linked_project = FALSE WHERE deal_id = $1`, [dealId]);
    return del;
  }

  /** Cockpit-project (enkel in de cockpit) van een deal, of null. */
  async getLocalProjectByDeal(dealId) {
    const res = await this.pool.query(`SELECT * FROM projects WHERE deal_id = $1 AND local_only`, [dealId]);
    return res.rows[0] || null;
  }

  async listLocalDealIds() {
    return new Set((await this.pool.query(`SELECT deal_id FROM projects WHERE local_only`)).rows.map((r) => r.deal_id));
  }

  /** Nieuw cockpit-project (fase 01, nog niets afgewerkt). Geeft het project-ID terug. */
  async createLocalProject({ dealId, title, scheme }) {
    const projectId = `ck-${dealId}`;
    await this.pool.query(
      `INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, cockpit_managed, local_only, billing_scheme, created_in_cockpit_at, synced_at)
       VALUES ($1,$2,$3,'01',FALSE,TRUE,TRUE,$4, now(), now())
       ON CONFLICT DO NOTHING`, [projectId, dealId, title, scheme || null]);
    await this.pool.query(`UPDATE deals SET has_linked_project = TRUE WHERE deal_id = $1`, [dealId]);
    return projectId;
  }

  async setBillingScheme(projectId, scheme) {
    await this.pool.query(`UPDATE projects SET billing_scheme = $2 WHERE project_id = $1 AND local_only`, [projectId, scheme]);
  }

  /** Cockpit-project verwijderen ("geen project nodig"): deal niet opnieuw automatisch voorzien. */
  async deleteLocalProject(projectId, author) {
    const row = (await this.pool.query(`SELECT deal_id FROM projects WHERE project_id = $1 AND local_only`, [projectId])).rows[0];
    if (!row) return false;
    if (isRegieDeal(row.deal_id)) return new RegieProjectService({ pool: this.pool }).remove(projectId);
    await this.pool.query(`INSERT INTO deal_no_project (deal_id, author) VALUES ($1,$2) ON CONFLICT (deal_id) DO NOTHING`, [row.deal_id, author || null]);
    // uren die hier manueel op gezet werden, komen terug bij "toe te wijzen"
    await this.pool.query(`UPDATE time_entries SET manual_project_id = NULL, ambiguous = TRUE WHERE manual_project_id = $1`, [projectId]);
    await this.pool.query(`DELETE FROM project_phase_history WHERE project_id = $1`, [projectId]);
    await this.pool.query(`DELETE FROM local_phase_done WHERE project_id = $1`, [projectId]);
    await this.pool.query(`DELETE FROM projects WHERE project_id = $1`, [projectId]);
    await this.pool.query(`UPDATE deals SET has_linked_project = FALSE WHERE deal_id = $1`, [row.deal_id]);
    return true;
  }

  async upsertProjectSnapshot({
    dealId,
    projectId,
    projectTitle,
    phaseHistory,
    unknownPhaseLabel,
    currentPhaseCode,
    closed,
    dataIssue,
    legacyProjectId = null,
    cockpitManaged = false,
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(`UPDATE deals SET has_linked_project = TRUE WHERE deal_id = $1`, [dealId]);

      await client.query(
        `INSERT INTO projects (project_id, deal_id, project_title, current_phase_code, closed, data_issue, unknown_phase_label, legacy_project_id, cockpit_managed, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
         ON CONFLICT (project_id) DO UPDATE SET
           deal_id = EXCLUDED.deal_id,
           project_title = EXCLUDED.project_title,
           current_phase_code = EXCLUDED.current_phase_code,
           -- cockpitfase blijft enkel zolang Teamleader op de basisfase staat (zie COCKPIT_PHASES)
           cockpit_phase_code = CASE WHEN (NOT EXCLUDED.closed AND ((projects.cockpit_phase_code = '03b' AND EXCLUDED.current_phase_code = '04') OR (projects.cockpit_phase_code = '05b' AND EXCLUDED.current_phase_code = '05') OR (projects.cockpit_phase_code IN ('06a','06b') AND EXCLUDED.current_phase_code = '06'))) THEN projects.cockpit_phase_code END,
           cockpit_phase_since = CASE WHEN (NOT EXCLUDED.closed AND ((projects.cockpit_phase_code = '03b' AND EXCLUDED.current_phase_code = '04') OR (projects.cockpit_phase_code = '05b' AND EXCLUDED.current_phase_code = '05') OR (projects.cockpit_phase_code IN ('06a','06b') AND EXCLUDED.current_phase_code = '06'))) THEN projects.cockpit_phase_since END,
           cockpit_phase_by = CASE WHEN (NOT EXCLUDED.closed AND ((projects.cockpit_phase_code = '03b' AND EXCLUDED.current_phase_code = '04') OR (projects.cockpit_phase_code = '05b' AND EXCLUDED.current_phase_code = '05') OR (projects.cockpit_phase_code IN ('06a','06b') AND EXCLUDED.current_phase_code = '06'))) THEN projects.cockpit_phase_by END,
           closed = EXCLUDED.closed,
           data_issue = EXCLUDED.data_issue,
           unknown_phase_label = EXCLUDED.unknown_phase_label,
           legacy_project_id = COALESCE(EXCLUDED.legacy_project_id, projects.legacy_project_id),
           cockpit_managed = EXCLUDED.cockpit_managed,
           synced_at = now()`,
        [projectId, dealId, projectTitle, currentPhaseCode, closed, dataIssue, unknownPhaseLabel, legacyProjectId, !!cockpitManaged]
      );

      for (const phase of PHASES) {
        const h = phaseHistory[phase.code];
        if (!h) continue;
        await client.query(
          `INSERT INTO project_phase_history
             (project_id, phase_code, done, completed_at, planned_ends_on, time_estimated_seconds, time_registered_seconds)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (project_id, phase_code) DO UPDATE SET
             done = EXCLUDED.done,
             -- einde van een fase: uit Teamleader als die het geeft, anders het moment waarop de sync
             -- de fase voor het eerst als klaar zag (heropend -> leeg)
             completed_at = CASE WHEN NOT EXCLUDED.done THEN NULL
               ELSE COALESCE(EXCLUDED.completed_at, project_phase_history.completed_at,
                             CASE WHEN NOT project_phase_history.done THEN now() END) END,
             planned_ends_on = EXCLUDED.planned_ends_on,
             time_estimated_seconds = EXCLUDED.time_estimated_seconds,
             time_registered_seconds = EXCLUDED.time_registered_seconds`,
          [projectId, phase.code, h.done, h.completedAt, h.plannedEndsOn, h.timeEstimated, h.timeRegistered]
        );
      }

      // Begin van de huidige fase vastleggen (voedt "dagen in fase" en de doorlooptijdanalyse).
      // Eén keer per fase: zolang het project in dezelfde fase blijft, verandert dit niet.
      // Eerste waarneming: de (geplande) startdatum van die fase uit Teamleader als die al
      // voorbij is, anders nu.
      if (currentPhaseCode) {
        const cur = phaseHistory[currentPhaseCode] || {};
        const today = new Date().toISOString().slice(0, 10);
        const startedOn = cur.startedOn && cur.startedOn <= today ? cur.startedOn : null;
        await client.query(
          `UPDATE project_phase_history
              SET entered_at = COALESCE(entered_at, $3::timestamptz, now())
            WHERE project_id = $1 AND phase_code = $2`,
          [projectId, currentPhaseCode, startedOn]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Sectie 6/12: bestelprioriteit = volgorde van dealClosedAt, over ALLE deals heen (ook gesloten dossiers behouden hun historische rang). */
  async recomputePriorityByDealClosedAt() {
    await this.pool.query(`
      WITH ranked AS (
        SELECT deal_id, ROW_NUMBER() OVER (ORDER BY deal_closed_at ASC) AS rnk
        FROM deals WHERE reopened_at IS NULL AND deal_id NOT LIKE 'regie-%' -- regieprojecten schuiven de bestelvolgorde niet op
      )
      UPDATE deals d SET priority_rank = ranked.rnk
      FROM ranked WHERE ranked.deal_id = d.deal_id
    `);
    await this.pool.query(`UPDATE deals SET priority_rank = NULL WHERE reopened_at IS NOT NULL AND priority_rank IS NOT NULL`);
  }

  async getLegacyProjectId(projectId) {
    const res = await this.pool.query(`SELECT legacy_project_id FROM projects WHERE project_id = $1`, [projectId]);
    return res.rows[0] ? res.rows[0].legacy_project_id : null;
  }

  async findByLegacyProjectId(legacyProjectId) {
    const res = await this.pool.query(
      `SELECT project_id, deal_id, project_title, local_only FROM projects WHERE legacy_project_id = $1`, [legacyProjectId]);
    return res.rows[0] || null;
  }

  async findDealIdByProjectId(projectId) {
    const res = await this.pool.query(`SELECT deal_id FROM projects WHERE project_id = $1`, [projectId]);
    return res.rows[0] ? res.rows[0].deal_id : null;
  }

  async setHold(projectId, reason, note) {
    await this.pool.query(`UPDATE projects SET hold_reason = $2, hold_note = $3 WHERE project_id = $1`, [
      projectId,
      reason,
      note,
    ]);
  }

  /** Fasen die in de cockpit op klaar gezet werden (projecten met cockpit-beheerde fasen). */
  async getLocalPhasesDone(projectId) {
    const res = await this.pool.query(`SELECT phase_code, done_at FROM local_phase_done WHERE project_id = $1`, [projectId]);
    const out = {};
    for (const r of res.rows) out[r.phase_code] = r.done_at;
    return out;
  }

  async setLocalPhaseDone(projectId, phaseCode, author) {
    await this.pool.query(
      `INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3) ON CONFLICT (project_id, phase_code) DO NOTHING`,
      [projectId, phaseCode, author || null]);
  }

  async isPlaced(projectId) {
    const res = await this.pool.query(`SELECT cockpit_placed FROM projects WHERE project_id = $1`, [projectId]);
    return !!(res.rows[0] && res.rows[0].cockpit_placed);
  }

  /** Zet een project zonder herkende fasen op het bord: deze fasen zijn klaar, de rest niet. */
  async placeOnBoard(projectId, doneCodes, author) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE projects SET cockpit_placed = TRUE WHERE project_id = $1', [projectId]);
      await client.query('DELETE FROM local_phase_done WHERE project_id = $1', [projectId]);
      for (const code of doneCodes) {
        // eslint-disable-next-line no-await-in-loop
        await client.query('INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3)', [projectId, code, author || null]);
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  }

  /** Afgesloten project terug open als cockpit-project: deze fasen zijn klaar, de rest niet. */
  async reopenLocal(projectId, doneCodes, scheme, author) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE projects SET closed = FALSE, local_only = TRUE, cockpit_managed = TRUE, billing_scheme = COALESCE(billing_scheme, $2), cockpit_phase_code = NULL, cockpit_phase_since = NULL, cockpit_phase_by = NULL, data_issue = NULL,
        created_in_cockpit_at = COALESCE(created_in_cockpit_at, now()) WHERE project_id = $1`, [projectId, scheme || null]);
      await client.query('DELETE FROM local_phase_done WHERE project_id = $1', [projectId]);
      for (const code of doneCodes) await client.query('INSERT INTO local_phase_done (project_id, phase_code, author) VALUES ($1,$2,$3)', [projectId, code, author || null]); // eslint-disable-line no-await-in-loop
      await client.query('UPDATE project_phase_history SET entered_at = NULL WHERE project_id = $1 AND NOT (phase_code = ANY($2::text[]))', [projectId, doneCodes]);
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  }

  async getProjectRow(projectId) {
    const res = await this.pool.query(`SELECT * FROM projects WHERE project_id = $1`, [projectId]);
    return res.rows[0] || null;
  }

  /** Opvolgvelden (enkel cockpit). Enkel meegegeven velden worden aangepast. */
  async setFollowup(projectId, fields, author) {
    const map = { deliveryDate: 'delivery_date', deliveryNote: 'delivery_note', waitingFor: 'waiting_for', waitingNote: 'waiting_note',
      deliverySupplierId: 'delivery_supplier_id', deliveryRef: 'delivery_order_ref' };
    const sets = []; const vals = [projectId]; const idx = {};
    for (const [k, col] of Object.entries(map)) {
      if (!(k in fields)) continue;
      vals.push(fields[k]); idx[k] = vals.length; sets.push(`${col} = $${vals.length}`);
    }
    if (!sets.length) return;
    // nieuwe leverdatum of andere leverancier -> rappelteller opnieuw vanaf nul
    if (idx.deliveryDate || idx.deliverySupplierId) {
      const changed = [
        idx.deliveryDate ? `delivery_date IS DISTINCT FROM $${idx.deliveryDate}::date` : null,
        idx.deliverySupplierId ? `delivery_supplier_id IS DISTINCT FROM $${idx.deliverySupplierId}::int` : null,
      ].filter(Boolean).join(' OR ');
      sets.push(`delivery_reminder_count = CASE WHEN ${changed} THEN 0 ELSE delivery_reminder_count END`,
        `delivery_last_reminder_at = CASE WHEN ${changed} THEN NULL ELSE delivery_last_reminder_at END`);
    }
    vals.push(author); sets.push(`followup_by = $${vals.length}`, 'followup_at = now()');
    await this.pool.query(`UPDATE projects SET ${sets.join(', ')} WHERE project_id = $1`, vals);
  }

  async setCockpitPhase(projectId, code, author, noFollowUp = false) {
    await this.pool.query(
      `UPDATE projects SET cockpit_phase_code = $2, cockpit_phase_since = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
         cockpit_phase_by = $3, cockpit_no_followup = $4 WHERE project_id = $1`, [projectId, code, code ? author : null, !!(code && noFollowUp)]);
  }

  async clearHold(projectId) {
    await this.pool.query(`UPDATE projects SET hold_reason = NULL, hold_note = NULL WHERE project_id = $1`, [projectId]);
  }
}

module.exports = ProjectsRepo;
