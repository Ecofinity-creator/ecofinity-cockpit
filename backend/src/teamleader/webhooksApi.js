const config = require('../config');

/**
 * Registreert onze webhook-ontvanger bij Teamleader (webhooks.register, bevestigd endpoint).
 * We registreren breed op deal- en project-gerelateerde types; de exacte lijst van
 * ondersteunde webhook-types verschilt per API-versie en wordt best opgevraagd/bevestigd
 * bij het opzetten van de marketplace-app (zie developer.focus.teamleader.eu/#/reference/other/webhooks).
 *
 * We ontwerpen de sync bewust ROBUUST tegen onzekerheid over de exacte type-namen:
 * élk binnenkomend webhook-event triggert gewoon een gerichte re-sync van de betrokken
 * deal/project, en een periodieke volledige poll (zie jobs/pollJob.js) vangt sowieso
 * alles op wat een webhook zou missen.
 */
async function registerWebhooks(client) {
  const url = webhookUrl(config.publicBaseUrl);
  const results = [];
  for (const type of CANDIDATE_TYPES) {
    try {
      await client.call('webhooks.register', { url, types: [type] });
      results.push({ type, ok: true });
    } catch (err) {
      // Een niet-bestaand of niet-toegestaan type mag de rest niet blokkeren.
      results.push({ type, ok: false, error: err.message });
    }
  }
  return results;
}

const webhookUrl = (base) => `${String(base).replace(/\/+$/, '')}/webhooks/teamleader/${config.webhookSecretPath}`;

/**
 * Na een verhuis (nieuw PUBLIC_BASE_URL): webhooks op het nieuwe adres registreren en die op het
 * oude adres afmelden. Het laatst geregistreerde adres staat in settings ('webhook_base_url').
 * Eerste keer zonder opgeslagen adres: enkel onthouden, tenzij OLD_PUBLIC_BASE_URL gezet is.
 */
async function syncWebhooksAfterMove(client, settingsRepo, { log = console.log } = {}) {
  const current = String(config.publicBaseUrl).replace(/\/+$/, '');
  if (!/^https:\/\//.test(current)) return { skipped: 'geen publiek https-adres' };
  const stored = await settingsRepo._get('webhook_base_url');
  const previous = String(stored || process.env.OLD_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!previous) { await settingsRepo._set('webhook_base_url', current); return { skipped: 'eerste keer, adres onthouden' }; }
  if (previous === current) return { skipped: 'adres ongewijzigd' };

  const registered = await registerWebhooks(client);
  const okCount = registered.filter((r) => r.ok).length;
  if (!okCount) throw new Error('Geen enkele webhook kon op het nieuwe adres geregistreerd worden; oude blijven staan.');
  let removed = 0;
  for (const type of CANDIDATE_TYPES) {
    try { await client.call('webhooks.unregister', { url: webhookUrl(previous), types: [type] }); removed++; } catch { /* bestond niet */ }
  }
  await settingsRepo._set('webhook_base_url', current);
  log(`▶ Webhooks verhuisd naar ${current}: ${okCount} geregistreerd, ${removed} oude afgemeld.`);
  return { registered: okCount, removed };
}

const CANDIDATE_TYPES = [
    'deal.created', 'deal.updated', 'deal.moved', 'deal.won', 'deal.lost', 'deal.deleted',
    'project.created', 'project.updated', 'project.deleted',
    'nextgenProject.created', 'nextgenProject.updated', 'nextgenProject.deleted',
    'milestone.created', 'milestone.updated', 'milestone.deleted',
    'timeTracking.added', 'timeTracking.updated', 'timeTracking.deleted',
  ];

module.exports = { registerWebhooks, syncWebhooksAfterMove, CANDIDATE_TYPES };
