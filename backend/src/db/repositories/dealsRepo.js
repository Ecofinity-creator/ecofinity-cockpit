class DealsRepo {
  constructor(pool) {
    this.pool = pool;
  }

  async upsertDeal({ dealId, customer, title, dealClosedAt, webUrl = null }) {
    await this.pool.query(
      `INSERT INTO deals (deal_id, customer, title, deal_closed_at, web_url, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (deal_id) DO UPDATE SET
         customer = EXCLUDED.customer,
         title = EXCLUDED.title,
         deal_closed_at = EXCLUDED.deal_closed_at,
         web_url = COALESCE(EXCLUDED.web_url, deals.web_url),
         updated_at = now()`,
      [dealId, customer, title, dealClosedAt, webUrl]
    );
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
