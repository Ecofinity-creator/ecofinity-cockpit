require('dotenv').config();

const config = {
  // Draait de server zonder echte Teamleader-koppeling/DB, met ingebakken voorbeelddata?
  // Handig om de REST-contracten en de frontend te testen vóórdat de Teamleader-marketplace-app
  // goedgekeurd is en er echte OAuth-credentials zijn.
  mockMode: (process.env.MOCK_MODE || 'true').toLowerCase() === 'true',

  port: parseInt(process.env.PORT || '4000', 10),

  teamleader: {
    clientId: process.env.TEAMLEADER_CLIENT_ID || '',
    clientSecret: process.env.TEAMLEADER_CLIENT_SECRET || '',
    redirectUri: process.env.TEAMLEADER_REDIRECT_URI || 'http://localhost:4000/oauth/callback',
    authorizeUrl: 'https://focus.teamleader.eu/oauth2/authorize',
    tokenUrl: 'https://focus.teamleader.eu/oauth2/access_token',
    apiBaseUrl: 'https://api.focus.teamleader.eu',
  },

  // Willekeurig, geheim pad-segment voor de webhook-ontvanger i.p.v. te vertrouwen op een
  // (niet publiek gedocumenteerde) payload-signature. Zie src/webhooks/receiver.js.
  webhookSecretPath: process.env.WEBHOOK_SECRET_PATH || 'CHANGE_ME_TO_A_RANDOM_STRING',
  publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://localhost:4000',

  // Origins die via de cockpit naar Teamleader mogen SCHRIJVEN (offerte-feedback, verloren zetten).
  allowedOrigins: (process.env.ALLOWED_ORIGINS || 'https://ecofinity-creator.github.io,http://localhost:4000,http://localhost:5500')
    .split(',').map((s) => s.trim()).filter(Boolean),

  // Klantmails via Microsoft 365 (Graph, app-only met Mail.Send). Leeg = mailen uitgeschakeld.
  mail: {
    tenantId: process.env.MS_TENANT_ID || '',
    clientId: process.env.MS_CLIENT_ID || '',
    clientSecret: process.env.MS_CLIENT_SECRET || '',
    from: process.env.MAIL_FROM || 'info@ecofinity.eu',
    // mailbox die de cockpit meeleest voor de offerte-opvolging (leeg = uit)
    watchMailbox: process.env.MAIL_WATCH_MAILBOX || '',
    // gedeelde mailbox met de klantmappen (Offertes -> Lopende projecten); 'off' = niet gebruiken
    // infobox waarin klanten antwoorden op het voorstel van uitvoeringsdatum ('off' = niet lezen)
    replyMailbox: process.env.MAIL_REPLY_MAILBOX === 'off' ? '' : (process.env.MAIL_REPLY_MAILBOX || process.env.MAIL_FROM || 'info@ecofinity.eu'),
    // contactformulieren van de website (afzender MAIL_CONTACTFORM_SENDERS) -> nieuwe klant in Teamleader ('off' = uit)
    contactFormMailbox: process.env.MAIL_CONTACTFORM_MAILBOX === 'off' ? '' : (process.env.MAIL_CONTACTFORM_MAILBOX || process.env.MAIL_REPLY_MAILBOX || process.env.MAIL_FROM || 'info@ecofinity.eu'),
    contactFormSenders: (process.env.MAIL_CONTACTFORM_SENDERS || 'noreply@ecofinity.eu').split(',').map((s) => s.trim()).filter(Boolean),
    foldersMailbox: process.env.MAIL_FOLDERS_MAILBOX === 'off' ? '' : (process.env.MAIL_FOLDERS_MAILBOX || 'shared@ecofinity.eu'),
  },

  db: {
    connectionString: process.env.DATABASE_URL || 'postgres://localhost:5432/ecofinity_cockpit',
  },

  // Sectie 9 uit de spec: configureerbare grenswaarde, default hier — wordt bij opstart
  // overschreven door de waarde uit de settings-tabel (of blijft dit als er geen DB is / mock-modus).
  defaultAttentionThresholdDays: 7,

  // Hoe vaak de veiligheids-poll draait naast de webhook-triggers (in minuten).
  // Webhooks houden de data vers; deze poll vangt gemiste/onbetrouwbare webhook-events op.
  pollIntervalMinutes: parseInt(process.env.POLL_INTERVAL_MINUTES || '15', 10),
  // Live projectsync: om de hoeveel minuten de lopende projecten opnieuw opgehaald worden.
  projectSyncMinutes: parseInt(process.env.PROJECT_SYNC_MINUTES || '5', 10),
  // Gewonnen deals zonder project tellen enkel als "project ontbreekt" als ze recenter dan dit gewonnen zijn
  // (oudere, historische deals zonder project worden niet meer getoond).
  missingProjectWindowDays: parseInt(process.env.MISSING_PROJECT_WINDOW_DAYS || '60', 10),
  // Minimale tijd tussen twee Teamleader-aanroepen. Bij "te veel aanvragen" (HTTP 429) wacht de
  // client sowieso automatisch; dit hoeft dus niet meer zo voorzichtig als vroeger (2000 ms).
  teamleaderMinIntervalMs: parseInt(process.env.TEAMLEADER_MIN_INTERVAL_MS || '400', 10),
};

module.exports = config;
