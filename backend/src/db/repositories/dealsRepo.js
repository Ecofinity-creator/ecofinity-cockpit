class DealsRepo {
  constructor(pool) {
    this.pool = pool;
  }

  async upsertDeal({ dealId, customer, title, dealClosedAt, webUrl = null, estimatedValue = null }) {
    const res = await this.pool.query(
      `INSERT INTO deals (deal_id, customer, title, deal_closed_at, web_url, estimated_value, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (deal_id) DO UPDATE SET
         customer = EXCLUDED.customer,
         title = EXCLUDED.title,
         -- besteldatum ligt vast zodra ze gekend is: Teamleader kan de windatum op vandaag zetten als een
         -- deal van fase of pijplijn verandert (bv. bij het opruimen van dealfasen)
         deal_closed_at = COALESCE(deals.deal_closed_at, EXCLUDED.deal_closed_at),
         web_url = COALESCE(EXCLUDED.web_url, deals.web_url),
         estimated_value = COALESCE(EXCLUDED.estimated_value, deals.estimated_value),
         reopened_at = NULL,
         reopened_status = NULL,
         updated_at = now()
       RETURNING deal_closed_at::text AS deal_closed_at`,
      [dealId, customer, title, dealClosedAt, webUrl, estimatedValue]
    );
    const orderedAt = (res && res.rows && res.rows[0] && res.rows[0].deal_closed_at) || dealClosedAt;
    // gewonnen deal binnen in de cockpit: o.a. meteen de productgroep-tag(s) in Teamleader zetten
    if (this.onWonDeal) setImmediate(() => Promise.resolve(this.onWonDeal(dealId, orderedAt)).catch((e) => console.warn('[deals] na gewonnen deal:', e.message)));
  }

  /**
   * Deal staat in Teamleader niet meer op gewonnen (terug naar open, of verloren): uit de actieve
   * lijsten halen. Project(en) blijven bewaard en komen terug zodra de deal opnieuw gewonnen is.
   * Geeft true terug als de deal hierdoor nieuw als heropend gemarkeerd werd.
   */
  async markReopened(dealId, status) {
    const res = await this.pool.query(
      `UPDATE deals SET reopened_at = now(), reopened_status = $2, updated_at = now()
        WHERE deal_id = $1 AND reopened_at IS NULL`, [dealId, status || null]);
    if (!res.rowCount) await this.pool.query(`UPDATE deals SET reopened_status = $2 WHERE deal_id = $1`, [dealId, status || null]);
    return res.rowCount > 0;
  }

  /** Deals met een lopend project (of zonder project) die als gewonnen gelden. */
  async listActiveDealIds() {
    const res = await this.pool.query(
      `SELECT d.deal_id FROM deals d
        WHERE d.reopened_at IS NULL
          AND (EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id AND NOT p.closed)
               OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.deal_id = d.deal_id))`);
    return res.rows.map((r) => r.deal_id);
  }

  async getWebUrl(dealId) {
    const res = await this.pool.query(`SELECT web_url FROM deals WHERE deal_id = $1`, [dealId]);
    return res.rows[0] ? res.rows[0].web_url : null;
  }

  async setWebUrl(dealId, webUrl) {
    await this.pool.query(`UPDATE deals SET web_url = $2 WHERE deal_id = $1`, [dealId, webUrl]);
  }
}

module.exports = DealsRepo;
