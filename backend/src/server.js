const express = require('express');
const cors = require('cors');
const config = require('./config');
const buildCockpitRouter = require('./api/cockpitRoutes');

async function main() {
  const app = express();

  // Doorstuurmodus: de oude backend (Oregon) na de verhuis naar Frankfurt. Geen databank, geen
  // achtergrondrondes; elke aanvraag (ook links in reeds verstuurde klantmails) gaat met 308 naar
  // het nieuwe adres. Zolang het domein zelf nog naar deze dienst wijst: 503 i.p.v. een lus.
  const redirectTo = String(process.env.REDIRECT_TO || '').replace(/\/+$/, '');
  if (redirectTo) {
    const targetHost = (() => { try { return new URL(redirectTo).host; } catch { return ''; } })();
    app.use((req, res) => {
      if (req.headers.host === targetHost) return res.status(503).type('text').send('Verhuis bezig — probeer binnen enkele minuten opnieuw.');
      res.redirect(308, redirectTo + req.originalUrl);
    });
    app.listen(config.port, () => console.log(`▶ DOORSTUURMODUS → ${redirectTo} (geen databank, geen rondes)`));
    return;
  }
  // diagnose geheugen: lopende aanvragen bijhouden (pad zonder ID's)
  app.use((req, res, next) => {
    const done = require('./memlog').track(`${req.method} ${req.path.replace(/\/[A-Za-z0-9-]{16,}/g, '/:id').slice(0, 60)}`);
    res.on('finish', done); res.on('close', done);
    next();
  });
  // standaard max. 100 KB; de NAS-mappenlijst (enkele MB) leest zijn eigen route in
  const jsonBody = express.json();
  app.use((req, res, next) => (req.path === '/api/nas/import' ? next() : jsonBody(req, res, next)));
  // De cockpit-frontend is een standalone HTML-artifact dat vanaf eender welke origin
  // (file://, een preview-sandbox, of straks jullie eigen hosting) kan draaien. Omdat dit
  // enkel leesoperaties + de settings-endpoints blootstelt (geen gevoelige klant-/betaaldata
  // buiten wat toch al in de cockpit te zien is), laten we alle origins toe. Vervang dit door
  // een whitelist van jullie eigen domein zodra de cockpit een vaste hosting-locatie heeft.
  const corsAll = cors();
  // Preflight (OPTIONS) voor ALLE routes centraal beantwoorden. Sinds de login stuurt de cockpit
  // bij elke aanvraag een Authorization-header mee, waardoor de browser vooraf een OPTIONS-aanvraag
  // doet; routers die CORS per route regelen (offertes, werk, fase-overgang) beantwoordden die niet.
  // Dit geeft enkel toestemming om de aanvraag te sturen; wie het antwoord mag lezen blijft per
  // router bepaald (schrijfacties enkel vanaf ALLOWED_ORIGINS).
  const preflight = cors({ origin: true, methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Authorization', 'Content-Type'], maxAge: 600 });
  app.use((req, res, next) => (req.method === 'OPTIONS' ? preflight(req, res, next) : next()));
  // /api/quotes regelt zijn eigen CORS: lezen overal, schrijven naar Teamleader enkel vanaf
  // ALLOWED_ORIGINS (zie api/quoteRoutes.js).
  // /api/phase-advance (schrijft naar Teamleader) regelt eveneens zijn eigen, strikte CORS.
  app.use('/api', (req, res, next) => (req.path.startsWith('/quotes') || req.path.startsWith('/quote-funnel') || req.path.startsWith('/phase-advance') || req.path.startsWith('/werk') || req.path.startsWith('/agenda') || req.path.startsWith('/invoice-holds') || req.path.startsWith('/quote-visits') || req.path.startsWith('/oproep') || req.path.startsWith('/mail') || req.path.startsWith('/finance') || req.path.startsWith('/tickets') ? next() : corsAll(req, res, next)));

  let dataProvider;
  let syncEngine = null;
  let quoteService;
  let mailboxWatcher = null;
  let folderMover = null;
  let contactForms = null;
  let replyWatcher = null;
  let lmraService = null;
  let visitReports = null;
  let inspections = null;
  let inspectionReports = null;
  let dataReminders = null;
  let premiums = null;
  let fluviusMails = null;
  let loanReminders = null;
  let invoiceHolds = null;
  let stockService = null;
  let supplierReminders = null;
  let repairService = null;
  let returnService = null;
  let timeService = null;
  let ledgerService = null; let assemblies = null;
  let agendaCopy = null;
  let awaitReplies = null;
  let callService = null;
  let appointmentNotices = null;
  let outOfOffice = null;
  let closures = null;
  let quoteFunnel = null;
  let interventions = null;
  let tickets = null;

  if (config.mockMode) {
    console.log('▶ MOCK_MODE actief — ingebakken voorbeelddata, geen echte Teamleader-koppeling of database nodig.');
    const MockDataProvider = require('./data/mockDataProvider');
    dataProvider = new MockDataProvider();
    const MockQuoteFollowupService = require('./quotes/mockQuoteFollowupService');
    quoteService = new MockQuoteFollowupService();
  } else {
    console.log('▶ LIVE-modus — koppelt met Postgres + Teamleader.');
    const fs = require('fs');
    const path = require('path');
    const pool = require('./db/pool');

    // Automatische migratie: het schema gebruikt overal CREATE TABLE IF NOT EXISTS, dus dit
    // is veilig om bij elke opstart opnieuw te draaien. Bespaart een handmatige psql-stap.
    try {
      const schemaSql = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8');
      await pool.query(schemaSql);
      console.log('▶ Databaseschema gecontroleerd/aangemaakt.');
    } catch (err) {
      console.error('Kon databaseschema niet toepassen:', err.message);
      throw err;
    }

    const SettingsRepo = require('./db/repositories/settingsRepo');
    const DealsRepo = require('./db/repositories/dealsRepo');
    const ProjectsRepo = require('./db/repositories/projectsRepo');
    const LiveDataProvider = require('./data/liveDataProvider');
    const TokenStore = require('./oauth/tokenStore');
    const TeamleaderClient = require('./teamleader/client');
    const DealsApi = require('./teamleader/dealsApi');
    const ProjectsApi = require('./teamleader/projectsApi');
    const SyncEngine = require('./sync/syncEngine');
    const buildOAuthRouter = require('./oauth/routes');
    const buildWebhookRouter = require('./webhooks/receiver');
    const { registerWebhooks } = require('./teamleader/webhooksApi');

    const settingsRepo = new SettingsRepo(pool);
    const dealsRepo = new DealsRepo(pool);
    const projectsRepo = new ProjectsRepo(pool);
    dataProvider = new LiveDataProvider(pool, settingsRepo);

    // logo voor de afwezigheidsmelding in Outlook (daar kan geen inline-bijlage mee)
    app.get('/logo/ecofinity-logo.png', (req, res) => { res.set('Cache-Control', 'public, max-age=86400'); res.sendFile(require('path').join(__dirname, 'mail', 'assets', 'ecofinity-logo.png')); });
    // Aanmelden: alle /api- en /admin-routes vragen een geldige sessie (zie auth/authRoutes.js).
    const { AuthService } = require('./auth/authService');
    const { buildRequireLogin, buildAuthRouter } = require('./auth/authRoutes');
    const { MicrosoftLogin } = require('./auth/microsoftLogin');
    const msLoginOn = MicrosoftLogin.enabled(process.env, config.mail);
    const authService = new AuthService({ pool, setupCode: process.env.SETUP_CODE || '', microsoftEnabled: msLoginOn });
    const microsoftLogin = msLoginOn ? new MicrosoftLogin({
      tenantId: config.mail.tenantId, clientId: config.mail.clientId, clientSecret: config.mail.clientSecret,
      redirectUri: process.env.MS_REDIRECT_URI || `${config.publicBaseUrl.replace(/\/+$/, '')}/api/auth/microsoft/callback`,
      allowedOrigins: config.allowedOrigins, authService,
    }) : null;
    app.use('/api/auth', buildAuthRouter({ authService, microsoftLogin }));
    app.use(['/api', '/admin'], buildRequireLogin(authService, config.allowedOrigins));
    // Gebruikersniveaus: gewone gebruikers krijgen nergens bedragen te zien (zie auth/roles.js).
    const { financeFilter, requireFinance } = require('./auth/roles');
    app.use('/api/finance', requireFinance);
    app.use('/api/phase-advance', (req, res, next) => (/\/financials\/?$/.test(req.path) ? requireFinance(req, res, next) : next()));
    app.use('/api', financeFilter);
    app.use('/api/links', require('./api/linksRoutes')({ pool }));
    let tlClientForMaterials = null; // wordt hieronder gezet zodra de Teamleader-client bestaat
    app.use('/api/materials', require('./api/materialsRoutes')({ pool, getClient: () => tlClientForMaterials }));

    // Documenten in SharePoint (Microsoft 365) — zelfde Entra-app als de klantmails.
    const { GraphClient } = require('./m365/graphClient');
    const { DocumentService } = require('./documents/documentService');
    const graph = new GraphClient({ tenantId: config.mail.tenantId, clientId: config.mail.clientId, clientSecret: config.mail.clientSecret });
    let datasheets = null;
    const documents = new DocumentService({ graph, pool, siteUrl: process.env.SHAREPOINT_SITE_URL || '' });
    app.use('/api/documents', require('./api/documentRoutes')({ documents }));
    // QR-code naar de Ecofinity-app (enkel adressen op de eigen hosting, eindigend op /app/).
    app.get('/api/app/qr', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      let u;
      try { u = new URL(String(req.query.url || '')); } catch (e) { return res.status(400).json({ error: 'Ongeldig adres.' }); }
      if (!config.allowedOrigins.includes(u.origin) || !/\/app\/$/.test(u.pathname)) return res.status(400).json({ error: 'Dit adres hoort niet bij de cockpit.' });
      try { res.json({ svg: await require('qrcode').toString(u.toString(), { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }), url: u.toString() }); } catch (e) { res.status(500).json({ error: e.message }); }
    });
    // Verbruiksmateriaal bijbestellen (app + cockpit), leverancier uit de materiaallijst.
    const { ReorderService } = require('./reorders/reorderService');
    app.use('/api/bestel', require('./api/reorderRoutes')({ reorders: new ReorderService({ pool }), allowedOrigins: config.allowedOrigins }));
    // Voorraad: op voorraad gekochte stukken toewijzen aan bestellingen (vrije voorraad bijhouden).
    const { StockService } = require('./stock/stockService');
    stockService = new StockService({ pool, getClient: () => tlClientForMaterials });
    app.use('/api/voorraad', require('./api/stockRoutes')({ stock: stockService, allowedOrigins: config.allowedOrigins }));
    // Foto's bij herstellingen en uitleningen (cockpit + app), in SharePoint onder "Werkplaats".
    const { PhotoService } = require('./photos/photoService');
    const photos = new PhotoService({ pool, graph, documents });
    app.use('/api/fotos', require('./api/photoRoutes')({ photos, allowedOrigins: config.allowedOrigins }));
    // Handleidingen (toestellen) — zelfde SharePoint-site, eigen hoofdmap, QR-codes naar de cockpit.
    const { MANUAL_DEFAULTS } = require('./documents/documentService');
    const manuals = new DocumentService({ graph, pool, siteUrl: process.env.SHAREPOINT_SITE_URL || '', settingsKey: 'manuals', defaults: MANUAL_DEFAULTS, minEditDepth: 1, label: 'map Handleidingen' });
    app.use('/api/manuals', require('./api/documentRoutes')({ documents: manuals, projects: false, allowedOrigins: config.allowedOrigins, qrcode: require('qrcode') }));
    // eigen machines: vaste plaats (bestelwagen, magazijn) + bijhorende handleiding en veiligheidskaart
    app.use('/api/machines', require('./api/machineRoutes')({ machines: new (require('./machines/machineService').MachineService)({ pool, manuals }), allowedOrigins: config.allowedOrigins, qrcode: require('qrcode') }));

    // Herstelfunctie voor deals die door een race-conditie tussen webhook-triggers en de
    // bulk-wachtrij als "has_linked_project=true" staan zonder bijhorende projects-rij (de
    // vergrendeling in syncEngine.js voorkomt dit voortaan). Idempotent. Draait automatisch bij
    // elke opstart, én is oproepbaar via POST /admin/repair-inconsistent-deals — nodig omdat de
    // server tijdens een langlopende achtergrond-sync soms dagenlang niet herstart wordt.
    async function repairInconsistentDeals() {
      const repairRes = await pool.query(`
        UPDATE deals SET has_linked_project = FALSE
        WHERE has_linked_project = TRUE
          AND deal_id NOT IN (SELECT deal_id FROM projects)
        RETURNING deal_id
      `);
      if (repairRes.rowCount > 0) {
        const repairedIds = repairRes.rows.map((r) => r.deal_id);
        const existingQueue = await settingsRepo.getPendingSyncQueue();
        const merged = Array.from(new Set([...existingQueue, ...repairedIds]));
        await settingsRepo.setPendingSyncQueue(merged);
      }
      return repairRes.rowCount;
    }

    try {
      const repaired = await repairInconsistentDeals();
      if (repaired > 0) {
        console.log(`▶ ${repaired} inconsistente deal(s) hersteld en opnieuw in de wachtrij gezet.`);
      }
    } catch (err) {
      console.error('Kon inconsistente deals niet herstellen (niet-kritiek, ga verder):', err.message);
    }

    const tokenStore = new TokenStore(settingsRepo);
    const client = require('./regie/regieDeal').attachRegieDeals(new TeamleaderClient(tokenStore), pool); // regieprojecten zonder deal
    // na een adreswissel (PUBLIC_BASE_URL) de Teamleader-webhooks mee verhuizen
    require('./teamleader/webhooksApi').syncWebhooksAfterMove(client, settingsRepo)
      .catch((err) => console.error('Webhooks verhuizen mislukt:', err.message));
    tlClientForMaterials = client;
    // Uitvoeringsafspraken uit de Teamleader-agenda (elke sync-ronde). Na `client` (anders crasht de start).
    const installations = new (require('./sync/installationSync').InstallationSync)({ client, pool });
    // eerste ronde kort na het opstarten (niet wachten op de eerstvolgende cron-aanroep)
    setTimeout(() => { const d = require('./memlog').track('agenda (eerste)'); installations.run().catch((err) => console.warn('[agenda] eerste ronde mislukt:', err.message)).finally(d); }, 30000);
    // Diagnose agenda-koppeling (enkel lezen; supervisors/beheerders) + ronde nu starten.
    app.get('/api/diagnostics/agenda/:projectId', async (req, res) => {
      if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
      if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.projectId)) return res.status(400).json({ error: 'Ongeldig project.' });
      try {
        if (req.query.run === '1') await installations.run().catch((e) => ({ error: e.message }));
        res.set('Cache-Control', 'no-store').json(await installations.diagnose(req.params.projectId));
      } catch (e) { res.status(502).json({ error: e.message }); }
    });
    const dealsApi = new DealsApi(client);
    const projectsApi = new ProjectsApi(client);
    syncEngine = new SyncEngine({ dealsApi, projectsApi, dealsRepo, projectsRepo, settingsRepo });
    // "↗ TL"-knop in de bestelwachtrij: stuurt door naar de deal in Teamleader. Deals die vóór
    // de web_url-kolom gesynchroniseerd werden, vullen we hier eenmalig aan via deals.info.
    app.get('/api/deals/:dealId/teamleader', async (req, res) => {
      const { dealId } = req.params;
      if (!/^[A-Za-z0-9-]{1,64}$/.test(dealId)) return res.status(400).send('Ongeldig deal-ID.');
      try {
        let url = await dealsRepo.getWebUrl(dealId);
        if (!url) {
          const deal = await dealsApi.getDeal(dealId);
          url = deal && deal.web_url;
          if (url) await dealsRepo.setWebUrl(dealId, url);
        }
        if (!url || !/^https:\/\/[a-z0-9.-]*teamleader\.eu\//i.test(url)) return res.status(404).send('Geen Teamleader-link gevonden voor deze deal.');
        res.redirect(302, url);
      } catch (err) {
        console.error('[deal-link]', err.message);
        res.status(502).send('Kon de deal niet in Teamleader opzoeken: ' + err.message);
      }
    });

    // Controle: project afgesloten, deal nog niet op "Afgewerkt"
    const openDeals = new (require('./phases/openDealsReport').OpenDealsReport)({
      client, projectsApi, pool, closer: new (require('./phases/projectCloser').ProjectCloser)({ client, dealsApi, projectsRepo, pool }),
    });
    app.get('/api/deals/nog-open', (req, res) => {
      if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
      return res.set('Cache-Control', 'no-store').json(openDeals.get());
    });
    app.post('/api/deals/nog-open/:dealId/afwerken', express.json(), async (req, res) => {
      if (req.user && !['admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Enkel voor supervisors en beheerders.' });
      const origin = req.get('origin');
      if (origin && !config.allowedOrigins.includes(origin)) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
      if (!req.body || req.body.confirm !== true) return res.status(400).json({ error: 'Bevestiging ontbreekt.' });
      try { return res.json(await openDeals.finish(req.params.dealId, req.user && req.user.name)); } catch (err) { return res.status(err.status || 502).json({ error: err.message }); }
    });

    const LiveProjectSync = require('./sync/liveProjectSync');
    const liveSync = new LiveProjectSync({ client, projectsApi, dealsApi, dealsRepo, syncEngine, pool, settingsRepo });
    // De oude wachtrij-aanpak is vervangen door de live sync: een eventueel achtergebleven
    // wachtrij van een vorige versie wordt leeggemaakt, en meteen een eerste ronde gestart.
    settingsRepo.setPendingSyncQueue([]).catch(() => {});
    setTimeout(() => liveSync.run().catch(() => {}), 5000);

    const QuotesApi = require('./teamleader/quotesApi');
    const QuoteFollowupService = require('./quotes/quoteFollowupService');
    quoteService = new QuoteFollowupService({ quotesApi: new QuotesApi(client), pool });

    app.use('/oauth', buildOAuthRouter(tokenStore));
    app.use('/webhooks', buildWebhookRouter(syncEngine));
    const buildPhaseAdvanceRouter = require('./api/phaseAdvanceRoutes');
    const financeService = new (require('./billing/financeService'))({ client, pool });
    const billing = new (require('./billing/billingService'))({ client, projectsRepo, pool, financeService });
    const { YukiService } = require('./yuki/yukiService');
    const yukiService = new YukiService({ pool });
    const { TimeTrackingService } = require('./billing/timeTrackingService');
    timeService = new TimeTrackingService({ client, pool, projectsApi });
    timeService.stock = stockService;
    const companyProfile = new (require('./billing/companyProfile').CompanyProfileService)({ pool, yuki: yukiService });
    ledgerService = new (require('./billing/ledgerService').LedgerService)({ pool, client });
    app.use('/api/finance/materiaal', require('./api/invoiceMaterialRoutes')({ materials: new (require('./billing/invoiceMaterials').InvoiceMaterials)({ pool, client, ledger: ledgerService }), allowedOrigins: config.allowedOrigins }));
    assemblies = new (require('./products/assemblyService').AssemblyService)({ pool, client, billing });
    app.use('/api/finance/samenstellingen', require('./api/assemblyRoutes')({ assemblies, allowedOrigins: config.allowedOrigins }));
    app.use('/api/finance/facturatie', require('./api/ledgerRoutes')({ ledger: ledgerService, allowedOrigins: config.allowedOrigins }));
    const regieProjects = new (require('./regie/regieProjectService').RegieProjectService)({ pool, projectsRepo, syncEngine, client });
    const openWork = new (require('./regie/openWorkService').OpenWorkService)({ pool, client, timeService, regieProjects });
    app.use('/api/finance', require('./api/financeRoutes')({ draftLinks: new (require('./billing/draftLinks').DraftLinks)({ client, pool, financeService, material: new (require('./billing/draftMaterial').DraftMaterial)({ client, pool, billing }) }), financeService, allowedOrigins: config.allowedOrigins, yukiService, timeService,
      noProject: new (require('./projects/dealsWithoutProject').DealsWithoutProject)({ pool, client }),
      regieProjects, openWork,
      profile: companyProfile,
      supplierTurnover: new (require('./yuki/supplierTurnover').SupplierTurnoverService)({ pool, client: yukiService.client, group: () => companyProfile.groupClient() }),
      ledgerFix: new (require('./billing/ledgerFixService').LedgerFixService)({ client, pool, billing }) }));
    const GraphMailer = require('./mail/graphMailer');
    const CustomerMailService = require('./mail/customerMailService');
    const mailService = new CustomerMailService({
      pool, client, projectsRepo,
      mailer: new GraphMailer({ tenantId: config.mail.tenantId, clientId: config.mail.clientId, clientSecret: config.mail.clientSecret, from: config.mail.from }),
    });
    // offerte-opvolging: mails van/aan klanten uit één mailbox meelezen (enkel als MAIL_WATCH_MAILBOX ingesteld is)
    const { MailboxWatcher } = require('./mail/mailboxWatcher');
    mailboxWatcher = new MailboxWatcher({ mailer: mailService.mailer, mailbox: config.mail.watchMailbox, pool, quoteService, client });
    // leveringsmails van leveranciers uit dezelfde mailbox -> leverdatum bij het juiste project
    const { DeliveryMailService } = require('./materials/deliveryMailService');
    const deliveryMails = new DeliveryMailService({ pool, projectsRepo, documents, mailbox: config.mail.watchMailbox, graph: (url) => mailboxWatcher._graph(url) });
    mailboxWatcher.deliveries = deliveryMails;
    // verhuis NAS -> SharePoint (koppeling, kopieerplan, sorteren)
    const { NasMigrationService } = require('./documents/nasMigration');
    const dossiers = new (require('./documents/dossierLayout').DossierService)({ pool, documents });
    const nasMigration = new NasMigrationService({ pool, documents, dossiers });
    const nasNames = new (require('./documents/nasNames').NasNameService)({ pool, client, documents, dossiers });
    app.use('/api/nas', require('./api/nasRoutes')({ nas: nasMigration, names: nasNames, allowedOrigins: config.allowedOrigins }));
    app.use('/api/leveringsmails', require('./api/deliveryMailRoutes')({ deliveries: deliveryMails, allowedOrigins: config.allowedOrigins }));
    const { LoanReminderService } = require('./mail/loanReminderService');
    loanReminders = new LoanReminderService({ pool, client, mailService });
    // Facturatie uitstellen per project + herinnering als het uitstel verlopen is
    const { InvoiceHoldService } = require('./billing/invoiceHoldService');
    invoiceHolds = new InvoiceHoldService({ pool, billing, projectsRepo, mailService });
    app.use('/api/invoice-holds', require('./api/invoiceHoldRoutes')({ holds: invoiceHolds, allowedOrigins: config.allowedOrigins }));
    // rappels naar leveranciers bij een verstreken leverdatum
    supplierReminders = new (require('./mail/supplierReminderService').SupplierReminderService)({ pool, mailService });
    app.use('/api/werk/leverrappels', require('./api/supplierReminderRoutes')({ reminders: supplierReminders, allowedOrigins: config.allowedOrigins }));
    // werfrisicoanalyse (LMRA) uit de app: PDF in het projectdossier + notitie op de deal (vóór /api/werk: eigen JSON-limiet)
    const { LmraService } = require('./safety/lmraService');
    lmraService = new LmraService({ pool, documents, photos, notes: new QuotesApi(client), client, mailService, appUrl: process.env.APP_URL || undefined });
    app.use('/api/werk/lmra', require('./api/lmraRoutes')({ lmra: lmraService, allowedOrigins: config.allowedOrigins }));
    // openstaande punten (losse eindjes): cockpit + app, mail de avond voordien, blok in de Teamleader-afspraak
    const { OpenPointsService } = require('./planning/openPointsService');
    const openPoints = new OpenPointsService({ pool, client, mailer: mailService.mailer, appUrl: process.env.APP_URL || 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/' });
    installations.openPoints = openPoints;
    app.use('/api/werk/punten', require('./api/openPointsRoutes')({ openPoints, allowedOrigins: config.allowedOrigins }));
    // interventies: installatie, facturatie, planning, werkbon, klantmails, alarm, mail uit info@
    // werkbonnen: overzicht + pdf, uit interventies en uit afspraken in de Planning (vóór /api/werk)
    const woHolder = { agenda: null };
    const workOrders = new (require('./workorders/workOrderService').WorkOrderService)({ pool, client, getAgenda: () => woHolder.agenda, openPoints });
    app.use('/api/werk/werkbonnen', require('./api/workOrderRoutes')({ workOrders, allowedOrigins: config.allowedOrigins }));
    // soort afspraak (bezoek/werk/taak) + bezoeksverslagen + ontbrekende verslagen (vóór /api/werk)
    lmraService.events = workOrders; // LMRA vanuit een afspraak (ook zonder project)
    visitReports = new (require('./planning/visitReportService').VisitReportService)({
      pool, workOrders, getAgenda: () => woHolder.agenda, notes: new QuotesApi(client), mailService,
      appUrl: process.env.APP_URL || undefined, ccEmail: process.env.REPORT_REMINDER_CC || config.mail.watchMailbox,
    });
    app.use('/api/werk/verslagen', require('./api/visitReportRoutes')({ reports: visitReports, allowedOrigins: config.allowedOrigins }));
    interventions = new (require('./interventions/interventionService').InterventionService)({ pool, client, mailService, billing, replyMailbox: config.mail.replyMailbox });
    // losse klantbestellingen (zonder deal/offerte), facturatie als concept in Teamleader
    const { LooseOrderService } = require('./orders/looseOrderService');
    const looseOrders = new LooseOrderService({ pool, client, billing });
    // regiewerk per project: uren, verplaatsingen, materialen (vóór /api/werk)
    const routeGeo = new (require('./geo/housePhotoService').HousePhotoService)();
    const regie = new (require('./regie/regieService').RegieService)({ pool, client, timeService, workOrders, looseOrders, billing, routes: new (require('./geo/routeService').RouteService)({ geo: routeGeo }),
      depot: async () => { const r = await pool.query("SELECT value->>'startAddress' AS a FROM settings WHERE key = 'inspection_round'").catch(() => null); return (r && r.rows[0] && r.rows[0].a) || 'Riedeplein 15, 9660 Brakel'; } });
    workOrders.routes = regie.routes; // rijtijd tussen twee afspraken in de Planning
    billing.regie = regie; // project in regie: conceptfactuur uit de gepresteerde uren
    app.use('/api/werk/regie', require('./api/regieRoutes')({ regie, allowedOrigins: config.allowedOrigins }));
    app.use('/api/bestellingen', require('./api/looseOrderRoutes')({ orders: looseOrders, allowedOrigins: config.allowedOrigins }));
    app.use('/api/werk', require('./api/workItemsRoutes')({ client, pool, allowedOrigins: config.allowedOrigins, loanReminders, interventions }));
    // tickets (service@/support@ -> gedeelde mailbox, standaard tickets@ecofinity.eu; in te stellen bij Instellingen -> Tickets)
    tickets = new (require('./tickets/ticketService').TicketService)({ pool, client, mailService, mailConfig: config.mail, defaultMailbox: process.env.TICKET_MAILBOX || 'tickets@ecofinity.eu' });
    interventions.openPoints = openPoints;
    tickets.interventions = interventions;
    tickets.ticketBilling = new (require('./tickets/ticketBilling').TicketBilling)({ pool, client, billing, interventions });
    app.use('/api/tickets', require('./api/ticketRoutes')({ tickets, allowedOrigins: config.allowedOrigins }));
    const { RepairService } = require('./repairs/repairService');
    repairService = new RepairService({ pool, mailService });
    app.use('/api/herstel', require('./api/repairRoutes')({ repairs: repairService, allowedOrigins: config.allowedOrigins, qrcode: require('qrcode') }));
    // retours naar leveranciers (etiket met barcode, ophaling, creditnota/vervangtoestel, rappels)
    const { ReturnService } = require('./returns/returnService');
    returnService = new ReturnService({ pool, mailService });
    app.use('/api/retours', require('./api/returnRoutes')({ returns: returnService, allowedOrigins: config.allowedOrigins, qrcode: require('qrcode') }));
    // klantmappen in de gedeelde mailbox mee laten verhuizen met de deal (Offertes -> Lopende projecten)
    const { FolderMover } = require('./mail/folderMover');
    const { customerNameOf } = require('./quotes/quoteViewMail');
    folderMover = new FolderMover({
      graph, pool, mailbox: config.mail.foldersMailbox,
      getOpenCustomers: async () => { const { deals, included } = await quoteService._getOpenDeals(false); return deals.map((d) => customerNameOf(d, included)); },
    });
    // contactformulieren van de website in info@ -> nieuwe klant in Teamleader, mail naar Postvak IN/Verwerkt
    if (config.mail.contactFormMailbox) {
      const { ContactFormService } = require('./mail/contactFormService');
      contactForms = new ContactFormService({ graph, client, pool, mailbox: config.mail.contactFormMailbox, senders: config.mail.contactFormSenders });
    }
    app.use('/api/mail', require('./api/mailRoutes')({ mailService, allowedOrigins: config.allowedOrigins, getWatcher: () => mailboxWatcher, getPremiums: () => premiums, getFolderMover: () => folderMover, getReplyWatcher: () => replyWatcher, getInspections: () => inspections, getReports: () => inspectionReports, getContactForms: () => contactForms }));
    // Materiaalfiche (A5 op het geleverde materiaal) bij "Geleverd, wachten op OK"
    const { MaterialFicheService } = require('./projects/materialFicheService');
    const { DatasheetService } = require('./documents/datasheetService');
    datasheets = new DatasheetService({ pool, client, documents, manuals });
    app.use('/api/datasheets', require('./api/datasheetRoutes')({ datasheets, allowedOrigins: config.allowedOrigins }));
    app.use('/api/materiaalfiche', require('./api/materialFicheRoutes')({ fiches: new MaterialFicheService({ pool, client, qrcode: require('qrcode'), allowedOrigins: config.allowedOrigins, documents }), allowedOrigins: config.allowedOrigins }));
    // Planning: weekrooster per medewerker (voorlopig met de Teamleader-agenda als bron)
    const { AgendaService, TeamleaderAgendaSource } = require('./planning/agendaService');
    const agenda = new AgendaService({ pool, source: new TeamleaderAgendaSource(client) });
    woHolder.agenda = agenda;
    agendaCopy = new (require('./planning/agendaCopy').AgendaCopy)({ pool, agenda });
    agenda.copy = agendaCopy;
    setTimeout(() => { agenda.lookups().catch(() => {}); }, 3000); // namen van de medewerkers klaar voor wie de app na een herstart opent
    // "Alles gefactureerd?": elke afspraak vanaf 1 januari met één status
    const billingCheck = new (require('./billing/billingCheck').BillingCheckService)({ pool, agenda, ledger: ledgerService, openWork, time: timeService });
    app.use('/api/finance/controle', require('./api/billingCheckRoutes')({ check: billingCheck, excludedUsers: () => timeService.excludedUsers(), allowedOrigins: config.allowedOrigins }));
    // regiewerken van de week in één keer factureren
    const regieWeek = new (require('./regie/regieWeek').RegieWeekService)({ pool, regie: billing.regie, ticketBilling: tickets.ticketBilling, check: billingCheck, excludedUsers: () => timeService.excludedUsers() });
    app.use('/api/finance/regie-week', require('./api/regieWeekRoutes')({ week: regieWeek, allowedOrigins: config.allowedOrigins }));
    const appointments = new (require('./planning/appointmentService').AppointmentService)({ pool, client, projectsRepo, openPoints, agenda });
    // Offerte-opvolging: afgelopen bezoeken uit de agenda voorstellen als opvolging
    const { QuoteVisitService } = require('./quotes/quoteVisitService');
    const quoteVisits = new QuoteVisitService({ pool, quoteService, agenda });
    visitReports.quoteVisits = quoteVisits; // bezoeksverslag "opvolging offerte" telt als offerte-opvolging
    app.use('/api/quote-visits', require('./api/quoteVisitRoutes')({ visits: quoteVisits, allowedOrigins: config.allowedOrigins }));
    // Telefonie: inkomende oproep (Bubble opent de cockpit met #bel=<nummer>) -> klant, offertes, projecten
    callService = new (require('./calls/callService').CallService)({ pool, client, quoteService });
    app.use('/api/oproep', require('./api/callRoutes')({ calls: callService, allowedOrigins: config.allowedOrigins }));
    // bevestigingsmail bij inplannen + WhatsApp-herinnering de avond ervoor
    appointmentNotices = new (require('./planning/appointmentNotices').AppointmentNotices)({
      pool, client, mailService, whatsapp: new (require('./whatsapp/whatsappClient').WhatsAppClient)(), agenda, regie: billing.regie,
    });
    agenda.notices = appointmentNotices;
    // afwezigheidsmelding in Outlook bij verlof uit Teamleader (Graph: MailboxSettings.ReadWrite)
    // sluitingsperiodes: melding in de cockpitmails (2 weken vooraf) + sluitingstekst als afwezigheidsmelding
    closures = new (require('./planning/closureService').ClosureService)({ pool, onChange: () => { if (outOfOffice) { outOfOffice._lastRun = 0; } } });
    closures.refreshNotice().catch((e) => console.warn('[sluiting]', e.message));
    appointments.closures = closures; // geen uitvoeringsvoorstel tijdens een sluitingsperiode
    outOfOffice = new (require('./planning/outOfOfficeService').OutOfOfficeService)({ pool, graph, agenda, mailService, publicBaseUrl: config.publicBaseUrl, closures });
    app.use('/api/agenda', require('./api/agendaRoutes')({ agenda, notices: appointmentNotices, allowedOrigins: config.allowedOrigins, interventions, outOfOffice, closures, regieProjects, openWork,
      // afspraak bij een deal bewaard -> agenda-koppeling meteen bijwerken (datum op de Kanban-kaart)
      onSaved: () => setTimeout(() => installations.run().catch((e) => console.warn('[agenda] na bewaren:', e.message)), 2000) }));
    // keuringen: voorstel keuringsdag + publiek formulier (rijksregisternummer, EAN) -> Teamleader
    inspections = new (require('./inspections/inspectionService').InspectionService)({ pool, client, notes: new QuotesApi(client), publicBaseUrl: config.publicBaseUrl });
    app.use('/keuring', require('./api/inspectionPublicRoutes')({ inspections }));
    // dagfiche per keuringsdag (volgorde, uren, routevoorstel, mail met het uur)
    inspections.days = new (require('./inspections/inspectionDayService').InspectionDayService)({ pool, client, geo: new (require('./geo/housePhotoService').HousePhotoService)() });
    inspections.days.linkFor = (token) => inspections.link(token);
    inspections.days.checkKnown = (projectId) => inspections.checkKnown(projectId);
    inspections.days.readCustomer = (type, id) => inspections.readCustomer(type, id);
    // keuringsverslagen: pdf in het dossier + gegevens voor de aanmelding bij Fluvius
    inspectionReports = new (require('./inspections/inspectionReportService').InspectionReportService)({ pool, documents, inspections, client, notes: new QuotesApi(client), mailer: mailService.mailer, compose: (b) => mailService._compose(b), orders: looseOrders,
      // verslagen uit de mailmap "Nog te verwerken keuringen"; na bewaren naar "Verwerkte keuringen"
      mailbox: new (require('./inspections/reportMailbox').ReportMailbox)({ pool, mailbox: config.mail.watchMailbox, graph: (url) => mailboxWatcher._graph(url),
        request: (method, url, body) => graph.request(method, url, body) }) });
    // bevestigingsmails van Fluvius in dezelfde mailbox: installatienummer bij het project, mail in het dossier
    fluviusMails = new (require('./inspections/fluviusMail').FluviusMails)({ pool, mailbox: config.mail.watchMailbox, graph: (url) => mailboxWatcher._graph(url), raw: (url) => graph.raw(url), reports: inspectionReports });
    // herinnering aan de klant als rijksregisternummer/EAN na enkele dagen nog ontbreekt
    dataReminders = new (require('./inspections/dataReminders').DataReminders)({ pool, inspections, mailService, ensureCustomer: (id) => inspectionReports._ensureCustomer(id) });
    // premies warmtepomp(boiler): aannemersattest invullen, tekenen en met uitleg naar de klant mailen
    premiums = new (require('./premiums/premiumService').PremiumService)({ pool, client, billing, inspections, documents });
    app.use('/api/premies', requireFinance, require('./api/premiumRoutes')({ premiums, allowedOrigins: config.allowedOrigins }));
    app.use('/api/werk/keuringen', require('./api/inspectionRoutes')({ inspections, reports: inspectionReports, days: inspections.days, mailService, allowedOrigins: config.allowedOrigins }));
    app.use('/api/phase-advance', buildPhaseAdvanceRouter({
      syncEngine, projectsApi, projectsRepo, settingsRepo, pool, allowedOrigins: config.allowedOrigins, client, dealsApi,
      billing, mailService, appointments, inspections,
      closer: new (require('./phases/projectCloser').ProjectCloser)({ client, dealsApi, projectsRepo, pool, ledger: ledgerService }),
      reopener: new (require('./phases/projectReopener').ProjectReopener)({ client, dealsApi, projectsApi, projectsRepo, settingsRepo, syncEngine, pool, ledger: ledgerService }),
    }));
    // offerte-mailreeks (3 opvolgmails na "Offerte verzonden"; stopt bij bestelling/verlies/antwoord)
    const { QuoteFunnelService } = require('./quotes/quoteFunnelService');
    quoteFunnel = new QuoteFunnelService({ pool, client, quoteService, mailService });
    quoteService.funnel = quoteFunnel;
    mailboxWatcher.funnel = quoteFunnel;
    // "Wacht op antwoord": mails waarop binnen x dagen antwoord moet komen, met herinnering vanuit dezelfde mailbox
    if (config.mail.watchMailbox) {
      const { indexOpenDeals } = require('./mail/mailboxWatcher');
      awaitReplies = new (require('./mail/awaitReplyService').AwaitReplyService)({
        pool, mailbox: config.mail.watchMailbox, graph: (url) => mailboxWatcher._graph(url), mailService, quoteService, closures,
        mailer: new GraphMailer({ tenantId: config.mail.tenantId, clientId: config.mail.clientId, clientSecret: config.mail.clientSecret, from: config.mail.watchMailbox }),
        dealsFor: async (addresses) => { const o = await quoteService._getOpenDeals(false); return (await mailboxWatcher._dealsFor(addresses, indexOpenDeals(o.deals, o.included))).dealIds; },
        funnelActive: async (addresses) => (await pool.query("SELECT to_email FROM quote_funnel WHERE status = 'active'")).rows.some((r) => String(r.to_email || '').toLowerCase().split(/[;,]\s*/).some((a) => addresses.includes(a))),
        cockpitUrl: `${config.allowedOrigins[0]}/ecofinity-cockpit/`,
      });
      app.use('/api/wacht-op-antwoord', require('./api/awaitReplyRoutes')({ service: awaitReplies, allowedOrigins: config.allowedOrigins }));
    }
    app.use('/api/quote-funnel', require('./api/quoteFunnelRoutes')({ funnel: quoteFunnel, allowedOrigins: config.allowedOrigins }));
    // mailingcampagnes naar klanten met een Teamleader-tag (+ publieke uitschrijfpagina)
    const mailing = new (require('./mailing/mailingService').MailingService)({ pool, client, mailService, publicBaseUrl: config.publicBaseUrl });
    app.use('/api/mailings', require('./api/mailingRoutes')({ mailing, allowedOrigins: config.allowedOrigins }));
    app.use('/uitschrijven', require('./api/unsubscribePublicRoutes')({ mailing }));
    mailing.startTimer();
    dealsRepo.onWonDeal = (dealId, closedAt) => mailing.autoTagDeal(dealId, closedAt);
    // antwoorden op het voorstel van uitvoeringsdatum lezen in de infobox
    const { AppointmentReplyWatcher } = require('./planning/appointmentReplyWatcher');
    replyWatcher = new AppointmentReplyWatcher({ mailer: mailService.mailer, mailbox: config.mail.replyMailbox, pool, appointments, mailService, notes: new QuotesApi(client) });
    // orderbevestigingen komen in info@: ook daar leveringsmails van leveranciers verwerken
    if (deliveryMails && config.mail.replyMailbox && config.mail.replyMailbox.toLowerCase() !== String(config.mail.watchMailbox || '').toLowerCase()) {
      replyWatcher.deliveries = deliveryMails;
      deliveryMails.extraMailboxes.push(config.mail.replyMailbox.toLowerCase());
    }
    replyWatcher.funnel = quoteFunnel;
    replyWatcher.rrn = new (require('./inspections/rrnMail').RrnMailHandler)({ pool, inspections }); // rijksregisternummer in een antwoord van de klant
    replyWatcher.notices = appointmentNotices; // antwoorden op uitnodigingen uit de Planning

    app.post('/admin/repair-inconsistent-deals', async (req, res) => {
      try {
        const repaired = await repairInconsistentDeals();
        res.json({ repaired, message: repaired > 0 ? 'Opnieuw in de wachtrij gezet, roep /admin/sync-now aan om ze te verwerken.' : 'Niets te herstellen.' });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/admin/debug-raw-project', async (req, res) => {
      // Tijdelijk diagnose-endpoint: toont de RUWE structuur van een project + zijn fasen,
      // zodat we het exacte veld voor "fase afgesloten" en de deal-koppeling met zekerheid
      // kunnen bevestigen i.p.v. te gokken. Optioneel ?id=<project_id> om een specifiek,
      // reeds gekend project te herbekijken i.p.v. het eerste uit de lijst.
      try {
        let project;
        if (req.query.id) {
          const projectRes = await client.call('projects-v2/projects.info', { id: req.query.id });
          project = projectRes.data;
        } else {
          const projectsRes = await client.call('projects-v2/projects.list', { page: { size: 1, number: 1 } });
          project = projectsRes.data && projectsRes.data[0];
        }
        let groups = null;
        if (project) {
          const groupsRes = await client.call('projects-v2/projectGroups.list', { filter: { project_id: project.id } });
          groups = groupsRes.data;
        }
        // Lijnen (taken/materialen) per project + per taak de detailstatus, om te bepalen
        // waaraan Teamleader een afgewerkte fase herkent. Elke stap apart in try/catch:
        // dit is diagnose, een fout in één call mag de rest niet verbergen.
        const tryCall = async (endpoint, body) => {
          try { return (await client.call(endpoint, body)).data; } catch (e) { return { error: e.message }; }
        };
        let lines = null;
        const taskDetails = [];
        if (project) {
          lines = await tryCall('projects-v2/projectLines.list', { project_id: project.id });
          if (Array.isArray(lines)) {
            for (const l of lines.slice(0, 15)) {
              const ref = l.line || l;
              if (ref && ref.type && /task/i.test(ref.type)) {
                // eslint-disable-next-line no-await-in-loop
                taskDetails.push({ ref, v2: await tryCall('projects-v2/tasks.info', { id: ref.id }) });
              }
            }
          }
        }
        // Oude projectmodule: milestones hebben wél een status (open/klaar). Kijk of hetzelfde
        // project daar ook bestaat (zelfde id) en wat de status per fase is.
        let legacy = null;
        if (project) {
          legacy = {
            project: await tryCall('projects.info', { id: project.id }),
            milestones: await tryCall('milestones.list', { filter: { project_id: project.id }, page: { size: 50, number: 1 } }),
          };
        }
        res.json({ project, groups, lines, taskDetails, legacy });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/admin/debug-legacy-projects', async (req, res) => {
      // Diagnose oude projectmodule: in de Teamleader-UI werkt Ecofinity nog in de oude module,
      // waar elke fase (milestone) een status open/klaar heeft. Hier kijken we of die data via
      // de API bereikbaar is en hoe we een oud project aan zijn deal kunnen koppelen.
      // Optioneel ?term=<klantnaam of titel> om gericht te zoeken.
      const tryCall = async (endpoint, body) => {
        try { return (await client.call(endpoint, body)).data; } catch (e) { return { error: e.message }; }
      };
      try {
        const filter = req.query.term ? { term: String(req.query.term).slice(0, 100) } : {};
        const projects = await tryCall('projects.list', { filter, page: { size: 3, number: 1 } });
        const out = [];
        if (Array.isArray(projects)) {
          for (const p of projects) {
            // eslint-disable-next-line no-await-in-loop
            const info = await tryCall('projects.info', { id: p.id });
            // eslint-disable-next-line no-await-in-loop
            const milestones = await tryCall('milestones.list', { filter: { project_id: p.id }, page: { size: 20, number: 1 } });
            out.push({ listItem: p, info, milestones });
          }
        }
        res.json({ projects: Array.isArray(projects) ? out : projects });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/admin/debug-quotation', async (req, res) => {
      // Diagnose facturatie: volledige offerte(s) van een deal (lijnen, aankoopprijzen, btw,
      // teksten/voorwaarden met facturatieschijven). Alleen lezen. ?dealId=<uuid>
      const dealId = String(req.query.dealId || '');
      if (!/^[A-Za-z0-9-]{1,64}$/.test(dealId)) return res.status(400).json({ error: 'dealId ontbreekt' });
      try {
        const deal = (await client.call('deals.info', { id: dealId })).data;
        const quotations = [];
        for (const ref of (deal.quotations || []).slice(0, 3)) {
          // eslint-disable-next-line no-await-in-loop
          const q = await client.call('quotations.info', { id: ref.id }).then((r) => r.data).catch((e) => ({ error: e.message }));
          quotations.push(q);
        }
        res.json({ deal: { id: deal.id, title: deal.title, status: deal.status, estimated_value: deal.estimated_value, custom_fields: deal.custom_fields }, quotations });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Diagnose (enkel lezen): wat schreef de cockpit naar Teamleader? (Kanban-verschuivingen)
    app.get('/admin/phase-writes', async (req, res) => {
      try {
        const days = Math.min(Math.max(Number(req.query.days) || 3, 1), 60);
        const rows = (await pool.query(
          `SELECT w.id, w.project_id, w.legacy_milestone_id, w.phase_code, w.author, w.created_at,
                  p.project_title, p.current_phase_code, p.legacy_project_id, d.title AS deal_title, d.customer
             FROM phase_writes w LEFT JOIN projects p ON p.project_id = w.project_id
             LEFT JOIN deals d ON d.deal_id = p.deal_id
            WHERE w.created_at > now() - make_interval(days => $1::int)
            ORDER BY w.created_at DESC LIMIT 200`, [days])).rows;
        const refCache = new Map();
        const out = [];
        for (const r of rows.slice(0, 80)) {
          let milestone = null; let reference = null;
          try {
            const m = (await client.call('milestones.info', { id: r.legacy_milestone_id })).data || {};
            milestone = { name: m.name, status: m.status };
            const pid = m.project && m.project.id;
            if (pid) {
              if (!refCache.has(pid)) refCache.set(pid, ((await client.call('projects.info', { id: pid })).data || {}).reference || null);
              reference = refCache.get(pid);
            }
          } catch (e) { milestone = { error: e.message }; }
          out.push({ ...r, milestone, reference });
        }
        res.json({ count: rows.length, writes: out });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.get('/admin/debug-billing', async (req, res) => {
      // Diagnose facturatie (alleen lezen): werken de scopes invoices/products, en wat hebben we
      // nodig om een conceptfactuur te maken (afdeling, btw-tarieven, artikels).
      const tryCall = async (endpoint, body) => {
        try { return (await client.call(endpoint, body)).data; } catch (e) { return { error: e.message }; }
      };
      const products = {};
      for (const term of ['Documentatie', 'Onderhoud']) {
        // eslint-disable-next-line no-await-in-loop
        const r = await tryCall('products.list', { filter: { term }, page: { size: 10, number: 1 } });
        products[term] = Array.isArray(r)
          ? r.map((p) => ({ id: p.id, code: p.code, name: p.name, price: p.selling_price, tax: p.tax || null })) : r;
      }
      const departments = await tryCall('departments.list', {});
      const taxRates = await tryCall('taxRates.list', { page: { size: 50, number: 1 } });
      const invoices = await tryCall('invoices.list', { page: { size: 2, number: 1 }, sort: [{ field: 'invoice_date', order: 'desc' }] });
      // Optioneel: de regels van één factuur bekijken (zijn artikels echt gekoppeld?).
      let invoiceLines;
      const invoiceId = typeof req.query.invoiceId === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.invoiceId) ? req.query.invoiceId : null;
      if (invoiceId) {
        const inv = await tryCall('invoices.info', { id: invoiceId });
        invoiceLines = inv && inv.grouped_lines
          ? inv.grouped_lines.flatMap((g) => (g.line_items || []).map((l) => ({
            description: l.description, product: l.product || null, product_id: l.product_id || null,
            product_category: l.product_category || null, unit_price: l.unit_price, tax: l.tax || null, keys: Object.keys(l),
          })))
          : inv;
      }
      res.json({
        ...(invoiceLines !== undefined ? { invoiceLines } : {}),
        products,
        departments: Array.isArray(departments) ? departments.map((d) => ({ id: d.id, name: d.name, status: d.status })) : departments,
        taxRates: Array.isArray(taxRates) ? taxRates.map((t) => ({ id: t.id, rate: t.rate, description: t.description, department: t.department })) : taxRates,
        invoicesSample: Array.isArray(invoices) ? invoices.map((i) => ({ id: i.id, number: i.invoice_number, status: i.status, department: i.department, project: i.project || null })) : invoices,
      });
    });

    app.get('/admin/quote-log-summary', async (req, res) => {
      // Diagnose scorebord: welke acties staan in het opvolglogboek (gegroepeerd, zonder klantgegevens).
      try {
        const r = await pool.query(`
          SELECT action, LEFT(COALESCE(content,''), 120) AS content, extra->>'bulk' AS bulk,
                 COALESCE(author,'') AS author, date_trunc('hour', created_at) AS uur, COUNT(*)::int AS n
            FROM quote_followup_log
           GROUP BY 1,2,3,4,5 ORDER BY uur, n DESC`);
        res.json(r.rows);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    app.post('/admin/register-webhooks', async (req, res) => {
      try {
        const results = await registerWebhooks(client);
        res.json({ results });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Eén synchronisatieronde. Wordt elke 5 minuten door de server zelf gestart, en ook door de
    // externe pinger (cron-job.org) via /admin/sync-now. Lopende onderdelen worden niet dubbel gestart.
    let chainRunning = false;
    let lastRoundAt = null;
    let memPeak = 0;
    const { roundDue, isWorkTime, settings: roundSettings } = require('./jobs/roundSchedule');
    let lastRoundMs = 0;
    const runRound = (source) => {
      lastRoundMs = Date.now();
      lastRoundAt = new Date(lastRoundMs).toISOString();
      // geheugengebruik in de logs, om een lek of een piek terug te vinden (Render-limiet: 512 MB)
      const m = process.memoryUsage();
      memPeak = Math.max(memPeak, m.rss);
      console.log(`[geheugen] rss ${Math.round(m.rss / 1048576)} MB · heap ${Math.round(m.heapUsed / 1048576)}/${Math.round(m.heapTotal / 1048576)} MB · extern ${Math.round(m.external / 1048576)} MB (buffers ${Math.round((m.arrayBuffers || 0) / 1048576)}) · arena ${process.env.MALLOC_ARENA_MAX || 'standaard'} · piek ${Math.round(memPeak / 1048576)} MB · ronde ${source}`);
      liveSync.run().catch((err) => console.error(`[${source}] live projectsync mislukt:`, err.message));
      quoteService.snapshotIfDue().catch((err) => console.warn(`[${source}] scorebord-snapshot mislukt:`, err.message));
      if (!chainRunning) {
        chainRunning = true;
        const doneChain = require('./memlog').track('keten');
        // offertebedragen (verkoop/kost) van lopende projecten aanvullen, per ronde een beperkt aantal
        billing.fillDealValues()
          .catch((err) => console.warn(`[${source}] dealwaarden ophalen mislukt:`, err.message))
          .then(() => billing.refreshFinancialsBatch())
          .then(() => { billing.catchUpPlannedHours().catch((err) => console.warn(`[${source}] voorziene uren:`, err.message)); })
          .catch((err) => console.warn(`[${source}] financieel bijwerken mislukt:`, err.message))
          .then(() => financeService.snapshotIfDue(dataProvider))
          .catch((err) => console.warn(`[${source}] financiële stand bewaren mislukt:`, err.message))
          .then(() => documents.ensureFoldersBatch(10))
          .catch((err) => console.warn(`[${source}] documentmappen aanmaken mislukt:`, err.message))
          .then(() => (datasheets ? datasheets.tick() : null))
          .catch((err) => console.warn(`[${source}] datasheets in de dossiers mislukt:`, err.message))
          .finally(() => { chainRunning = false; doneChain(); require('./memlog').memlog('keten einde (dealwaarden/financieel/mappen)'); });
      }
      // Projectfacturen en agenda los van de keten (hebben elk hun eigen bewaking tegen dubbel lopen).
      const doneFin = require('./memlog').track('projectfacturen');
      financeService.refreshProjectsBatch(40).catch((err) => console.warn(`[${source}] projectfacturen bijwerken mislukt:`, err.message))
        .finally(() => { doneFin(); require('./memlog').memlog('projectfacturen einde'); });
      if (ledgerService) ledgerService.run().catch((err) => console.warn(`[${source}] facturatieoverzicht mislukt:`, err.message));
      if (assemblies) assemblies.run().catch((err) => console.warn(`[${source}] prijzen van onderdelen mislukt:`, err.message));
      if (awaitReplies) awaitReplies.run().catch((err) => console.warn(`[${source}] wacht op antwoord mislukt:`, err.message));
      if (agendaCopy) agendaCopy.run().catch((err) => console.warn(`[${source}] kopie van de agenda mislukt:`, err.message));
      if (timeService) timeService.run().catch((err) => console.warn(`[${source}] uren ophalen mislukt:`, err.message));
      if (repairService) repairService.runDue().catch((err) => console.warn(`[${source}] rappels herstellingen mislukt:`, err.message));
      if (returnService) returnService.runDue().catch((err) => console.warn(`[${source}] rappels retours mislukt:`, err.message));
      if (supplierReminders) supplierReminders.runDue().catch((err) => console.warn(`[${source}] rappels leveranciers mislukt:`, err.message));
      if (lmraService) lmraService.runReminders().catch((err) => console.warn(`[${source}] herinneringen risicoanalyse mislukt:`, err.message));
      if (visitReports) visitReports.runReminders().catch((err) => console.warn(`[${source}] herinneringen verslagen mislukt:`, err.message));
      if (invoiceHolds) invoiceHolds.runDue().catch((err) => console.warn(`[${source}] herinneringen uitgestelde facturatie mislukt:`, err.message));
      if (interventions) interventions.runAlerts().catch((err) => console.warn(`[${source}] alarm interventies mislukt:`, err.message));
      if (quoteFunnel) quoteFunnel.runDue().catch((err) => console.warn(`[${source}] offertemails mislukt:`, err.message));
      if (tickets) tickets.runDue().catch((err) => console.warn(`[${source}] tickets mislukt:`, err.message));
      if (loanReminders) loanReminders.runDue().catch((err) => console.warn(`[${source}] herinneringen uitleningen mislukt:`, err.message));
      if (mailboxWatcher) mailboxWatcher.run().catch((err) => console.warn(`[${source}] mailbox meelezen mislukt:`, err.message));
      if (callService) callService.run().catch((err) => console.warn(`[${source}] telefoonnummers inlezen mislukt:`, err.message));
      if (inspections) { inspections.retryPending().catch(() => {}); inspections.advanceConfirmed().catch(() => {}); }
      if (fluviusMails) fluviusMails.run().catch((err) => console.warn(`[${source}] mails van Fluvius lezen mislukt:`, err.message));
      if (dataReminders) dataReminders.run().catch((err) => console.warn(`[${source}] herinneringen keuringsgegevens mislukt:`, err.message));
      if (premiums) premiums.scan().catch((err) => console.warn(`[${source}] premies nakijken mislukt:`, err.message));
      if (inspectionReports) inspectionReports.fillDevices().catch((err) => console.warn(`[${source}] toestellen op keuringsverslagen:`, err.message));
      if (inspectionReports && inspectionReports.mailbox.configured) inspectionReports.scan().catch((err) => console.warn(`[${source}] keuringsverslagen lezen mislukt:`, err.message));
      if (appointmentNotices) appointmentNotices.runReminders().then((r) => { if (r && r.sent) console.log(`[whatsapp] ${r.sent} herinnering(en) verstuurd`); }).catch((err) => console.warn('[whatsapp]', err.message));
      if (replyWatcher) replyWatcher.run().catch((err) => console.warn(`[${source}] antwoorden afspraken lezen mislukt:`, err.message));
      if (closures) closures.refreshNotice().catch(() => {});
      if (outOfOffice) outOfOffice.runDue().catch((err) => console.warn(`[${source}] afwezigheidsmeldingen mislukt:`, err.message));
      if (contactForms) contactForms.run().catch((err) => console.warn(`[${source}] contactformulieren verwerken mislukt:`, err.message));
      if (folderMover) folderMover.run().catch((err) => console.warn(`[${source}] mailmappen verplaatsen mislukt:`, err.message));
      const doneAg = require('./memlog').track('agenda');
      installations.run().catch((err) => console.warn(`[${source}] agenda-afspraken ophalen mislukt:`, err.message))
        .finally(() => { doneAg(); require('./memlog').memlog('agenda einde'); });
    };
    // elke minuut kijken of er een ronde moet draaien: in de werkuren om de 5 min, daarbuiten om de 30 min
    setInterval(() => { if (roundDue(lastRoundMs)) runRound('planner'); }, 60 * 1000);
    setTimeout(() => runRound('planner'), 60 * 1000);

    // cron-job.org: volgt hetzelfde ritme (geen extra rondes); ?force=1 forceert een ronde
    app.post('/admin/sync-now', (req, res) => {
      const due = req.query.force === '1' || roundDue(lastRoundMs);
      const s = roundSettings();
      res.status(202).json({ started: due, lastRoundAt, workTime: isWorkTime(), everyMinutes: isWorkTime() ? s.workMinutes : s.quietMinutes,
        message: due ? 'Ronde live projectsync gestart. Volg via /admin/sync-status.' : 'Overgeslagen: de vorige ronde is nog recent genoeg.' });
      if (due) runRound('admin');
    });

    // Behouden voor compatibiliteit: doet nu hetzelfde als sync-now (één volledige live ronde).
    app.post('/admin/resync-all', (req, res) => {
      res.status(202).json({ started: true, message: 'Ronde live projectsync gestart (enkel lopende projecten). Volg via /admin/sync-status.' });
      liveSync.run().catch((err) => console.error('[admin] live projectsync mislukt:', err.message));
    });

    app.get('/admin/sync-status', async (req, res) => {
      try {
        const lastSyncAt = await settingsRepo.getLastSyncTimestamp();
        const pendingQueue = await settingsRepo.getPendingSyncQueue();
        const issuesRes = await pool.query(
          `SELECT deal_id, message, occurred_at FROM sync_issues ORDER BY occurred_at DESC LIMIT 10`
        );
        const projectCountRes = await pool.query(`SELECT COUNT(*) FROM deals`);
        res.json({
          lastSyncAt,
          liveSync: liveSync.lastRun ? { ...liveSync.lastRun, running: liveSync._running } : { running: liveSync._running },
          syncComplete: pendingQueue.length === 0 && !!lastSyncAt,
          remainingInQueue: pendingQueue.length,
          totalDealsInDatabase: Number(projectCountRes.rows[0].count),
          recentIssues: issuesRes.rows,
          recentWebhooks: syncEngine.recentWebhooks || [],
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // live projectsync zit in de gewone ronde (runRound); geen aparte planning meer, anders dubbel verkeer
  }

  const buildQuoteRouter = require('./api/quoteRoutes');
  app.use('/api/quotes', buildQuoteRouter(quoteService, { allowedOrigins: config.allowedOrigins }));
  // foto van de woning (luchtfoto Vlaanderen; Street View als GOOGLE_MAPS_API_KEY ingesteld is)
  { const { HousePhotoService, buildHousePhotoRouter } = require('./geo/housePhotoService');
    app.use('/api/woningfoto', buildHousePhotoRouter(new HousePhotoService())); }
  app.use('/api', buildCockpitRouter(dataProvider));

  app.get('/health', (req, res) => res.json({ ok: true, mockMode: config.mockMode }));
  // cron-job.org: offerte-mailreeks gezond? 200 = ok, 503 = probleem (met reden). Geen klantgegevens.
  app.get('/health/offertemails', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!quoteFunnel) return res.status(503).json({ ok: false, status: 'niet gestart', problems: ['offerte-mailreeks niet geladen (geen live koppeling?)'] });
    try {
      const h = await quoteFunnel.health();
      res.status(h.ok ? 200 : 503).json(h);
    } catch (e) { res.status(503).json({ ok: false, status: 'probleem', problems: [`controle mislukt: ${e.message}`] }); }
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: err.message });
  });

  app.listen(config.port, () => {
    console.log(`Ecofinity cockpit-backend luistert op http://localhost:${config.port}`);
    require('./memlog').memlog('na opstarten');
    require('./memlog').startSampler();
    if (config.mockMode) {
      console.log(`Probeer: curl http://localhost:${config.port}/api/cockpit-data`);
    } else {
      console.log(`Start koppeling via: http://localhost:${config.port}/oauth/authorize`);
    }
  });
}

main().catch((err) => {
  console.error('Kon server niet starten:', err);
  process.exit(1);
});
