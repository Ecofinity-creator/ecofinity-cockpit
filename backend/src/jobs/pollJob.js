const cron = require('node-cron');
const config = require('../config');

/**
 * Draait elke PROJECT_SYNC_MINUTES een ronde van de live projectsync (enkel lopende projecten).
 * Webhooks blijven een versnelling; deze ronde is het vangnet en herstelt zichzelf telkens.
 */
function startPollJob(liveSync) {
  const minutes = Math.max(1, config.projectSyncMinutes);
  const cronExpr = `*/${minutes} * * * *`;
  console.log(`[poll] live projectsync elke ${minutes} minuten (${cronExpr})`);
  cron.schedule(cronExpr, () => {
    liveSync.run().catch((err) => console.error('[poll] live projectsync mislukt:', err.message));
  });
}

module.exports = startPollJob;
