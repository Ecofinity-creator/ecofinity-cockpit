const express = require('express');
const cors = require('cors');
const { EntryTitles } = require('../billing/entryTitles');
const { parseAmount, setExtraCost, setCostIgnored } = require('../billing/extraCost');

/**
 * /api/finance — financiële opvolging (enkel lezen). Enkel vanuit de cockpit-origins,
 * omdat het om bedrijfscijfers gaat.
 */
function buildFinanceRouter({ financeService, allowedOrigins, yukiService = null, timeService = null, ledgerFix = null, profile = null, regieProjects = null, noProject = null, supplierTurnover = null, openWork = null, draftLinks = null }) {
  const router = express.Router();
  const isAllowed = (origin) => !origin || allowedOrigins.includes(origin);
  router.use(cors({ origin: (origin, cb) => cb(null, isAllowed(origin)) }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!isAllowed(req.get('origin'))) return res.status(403).json({ error: 'Enkel vanuit de cockpit.' });
    next();
  });
  const yearOf = (q) => {
    const y = Number(q);
    const now = new Date().getFullYear();
    return Number.isInteger(y) && y >= 2015 && y <= now + 1 ? y : now;
  };

  const overview = async (req, refresh) => {
    const year = yearOf(req.query.year);
    let yearData = null; let yearError = null;
    try { yearData = await financeService.yearSummary(year, { refresh }); } catch (err) { yearError = err.message; }
    const { projects, pending } = await financeService.projectTotals();
    let monthBalances = [];
    try { monthBalances = await financeService.monthEndBalances(year); } catch (err) { console.warn('[financieel] maandstanden:', err.message); }
    let draftDiagnosis = {};
    if (yearData && Array.isArray(yearData.draftList)) {
      try { draftDiagnosis = await financeService.diagnoseDrafts(yearData.draftList, projects); } catch (err) { console.warn('[financieel] controle concepten:', err.message); }
    }
    return { year, yearSummary: yearData, yearError, projects, pendingProjects: pending, draftDiagnosis, monthBalances, lastBatch: financeService.lastBatch || null, lastProjectError: financeService.lastProjectError || null, failedProjects: financeService.lastFailed || null, generatedAt: new Date().toISOString() };
  };

  // bedrijfsprofiel (naslagwerk): lonen en resultaten, dus enkel voor beheerders
  const prof = (fn) => async (req, res) => {
    try {
      if (req.user && req.user.role !== 'admin') throw Object.assign(new Error('Enkel voor beheerders.'), { status: 403 });
      if (!profile) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 });
      res.json(await fn(req));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  };
  router.get('/profiel', prof((req) => profile.get(yearOf(req.query.year))));
  router.get('/profiel/groep', prof((req) => profile.group(yearOf(req.query.year)))); // apart: eerste keer traag
  router.post('/profiel', express.json({ limit: '500kb' }), prof((req) => profile.save(req.body || {})));

  // ontbrekende grootboekrekening op facturen: nakijken (leest enkel) en aanvullen
  const ledger = (fn) => async (req, res) => {
    try { if (!ledgerFix) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 }); res.json(await fn(req)); } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  };
  router.get('/rekeningnummers', ledger(() => ledgerFix.status()));
  router.post('/rekeningnummers/nakijken', ledger(() => ledgerFix.startScan()));
  router.post('/rekeningnummers/aanvullen', express.json(), ledger((req) => ledgerFix.fix((req.body || {}).ids, (req.user && req.user.name) || null)));

  // conceptfactuur aan een project koppelen (Controle conceptfacturen)
  const UID = /^[0-9a-f-]{36}$/i;
  const dl = (fn) => async (req, res) => {
    try {
      if (!draftLinks) throw Object.assign(new Error('Niet beschikbaar.'), { status: 503 });
      if (!UID.test(req.params.id)) throw Object.assign(new Error('Ongeldige factuur.'), { status: 400 });
      res.json(await fn(req));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  };
  router.get('/concepten/:id/projecten', dl((req) => draftLinks.candidates(req.params.id, req.query.q)));
  router.post('/concepten/:id/koppelen', express.json(), dl((req) => {
    const pid = String((req.body || {}).projectId || '');
    if (!/^[A-Za-z0-9-]{1,64}$/.test(pid)) throw Object.assign(new Error('Ongeldig project.'), { status: 400 });
    return draftLinks.link(req.params.id, pid, (req.user && req.user.name) || null);
  }));

  // lijnen van een factuur lezen, en materiaal achteraan op een concept zetten
  router.get('/concepten/:id/lijnen', dl((req) => draftLinks.material.lines(req.params.id)));
  router.post('/concepten/:id/materiaal', express.json(), dl((req) => draftLinks.material.add(req.params.id, (req.body || {}).lines, (req.user && req.user.name) || null)));

  router.get('/overview', async (req, res) => {
    try { res.json(await overview(req, false)); } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // "Nu bijwerken": een portie projecten + het jaartotaal opnieuw ophalen
  router.post('/refresh', async (req, res) => {
    try {
      const batch = await financeService.refreshProjectsBatch(40);
      res.json({ ...(await overview(req, true)), batch });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // Instellingen voor de gecorrigeerde cijfers (standaardvoorraad klein materiaal)
  const FS_KEY = 'finance_settings';
  const getFs = async () => {
    const r = await financeService.pool.query('SELECT value FROM settings WHERE key = $1', [FS_KEY]);
    const v = (r.rows[0] && r.rows[0].value) || {};
    return {
      standardStock: Number.isFinite(Number(v.standardStock)) ? Number(v.standardStock) : 100000,
      laborCostPerHour: Number.isFinite(Number(v.laborCostPerHour)) && v.laborCostPerHour !== null ? Number(v.laborCostPerHour) : 30,
      // medewerkers wier uren niet meetellen (null = nog niet ingesteld -> standaard: Steven en Isabel)
      excludedUsers: Array.isArray(v.excludedUsers) ? v.excludedUsers : null,
    };
  };
  router.get('/settings', async (req, res) => {
    try { res.json(await getFs()); } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.post('/settings', express.json(), async (req, res) => {
    try {
      const body = req.body || {};
      const cur = await getFs();
      const parse = (x) => Number(String(x).replace(',', '.').replace(/[^\d.-]/g, ''));
      if (body.standardStock !== undefined) {
        const n = parse(body.standardStock);
        if (!Number.isFinite(n) || n < 0 || n > 10000000) return res.status(400).json({ error: 'Ongeldig bedrag.' });
        cur.standardStock = Math.round(n);
      }
      if (body.excludedUsers !== undefined) {
        if (!Array.isArray(body.excludedUsers) || body.excludedUsers.some((x) => !/^[A-Za-z0-9-]{1,64}$/.test(String(x)))) return res.status(400).json({ error: 'Ongeldige medewerkers.' });
        cur.excludedUsers = body.excludedUsers.slice(0, 50);
      }
      if (body.laborCostPerHour !== undefined) {
        const n = parse(body.laborCostPerHour);
        if (!Number.isFinite(n) || n < 0 || n > 500) return res.status(400).json({ error: 'Ongeldige uurkost.' });
        cur.laborCostPerHour = Math.round(n * 100) / 100;
      }
      await financeService.pool.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [FS_KEY, JSON.stringify(cur)]);
      res.json(await getFs());
    } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // standaard (nog niets ingesteld): uren van Steven en Isabel tellen niet mee in de nacalculatie
  const defaultExcluded = async (ex) => {
    if (Array.isArray(ex)) return ex;
    const users = timeService ? await timeService.userList() : [];
    return users.filter((u) => /^(steven|isabel)\b/i.test(u.name)).map((u) => u.id);
  };

  // Werkbonnen en uren zonder project (Werkbonnen & verslagen -> Zonder project)
  const ow = (fn) => async (req, res) => {
    try { if (!openWork) return res.status(503).json({ error: 'Niet beschikbaar.' }); return res.json(await fn(req)); } catch (err) { return res.status(err.status && err.status < 500 ? err.status : 502).json({ error: err.message }); }
  };
  const owName = (req) => (req.user && req.user.name) || null;
  const owOpts = async (req) => ({ days: req.query.dagen, ignored: req.query.genegeerd === '1', excluded: await defaultExcluded((await getFs()).excludedUsers) });
  router.get('/zonder-project', ow(async (req) => openWork.list(await owOpts(req))));
  router.get('/zonder-project/titels', ow(async (req) => openWork.titles(await owOpts(req))));
  router.post('/zonder-project/regie', express.json({ limit: '200kb' }), ow((req) => openWork.create(req.body || {}, owName(req))));
  router.post('/zonder-project/toewijzen', express.json({ limit: '200kb' }), ow((req) => openWork.assign(req.body || {}, owName(req))));
  router.post('/zonder-project/negeren', express.json({ limit: '200kb' }), ow((req) => openWork.ignore(req.body || {}, owName(req))));

  // Marge per project (verkoop − materiaal − uren x interne uurkost)
  router.get('/margins', async (req, res) => {
    try {
      if (!timeService) return res.json({ configured: false, projects: [], unassigned: [] });
      const status = ['open', 'closed', 'all'].includes(req.query.status) ? req.query.status : 'all';
      const { laborCostPerHour, excludedUsers } = await getFs();
      res.json(await timeService.margins({ status, laborCostPerHour, excludedUsers: await defaultExcluded(excludedUsers) }));
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.post('/margins/assign', express.json(), async (req, res) => {
    try {
      const { customerId, projectId } = req.body || {};
      if (!timeService || !/^[A-Za-z0-9-]{1,64}$/.test(String(customerId || '')) || !/^[A-Za-z0-9-]{1,64}$/.test(String(projectId || ''))) return res.status(400).json({ error: 'Ongeldige gegevens.' });
      res.json(await timeService.assignCustomer(customerId, projectId));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  router.get('/margins/entries', async (req, res) => {
    try {
      const customerId = String(req.query.customerId || '');
      if (!timeService || !/^[A-Za-z0-9-]{1,64}$/.test(customerId)) return res.status(400).json({ error: 'Ongeldige klant.' });
      res.json({ entries: await timeService.entriesFor(customerId, await defaultExcluded((await getFs()).excludedUsers)) });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  // Titel van de werkbon (afspraak in Teamleader) bij elke registratie; apart, zodat de lijst zelf er niet op wacht
  let titles = null;
  router.get('/margins/entry-titles', async (req, res) => {
    try {
      const customerId = String(req.query.customerId || '');
      if (!timeService || !/^[A-Za-z0-9-]{1,64}$/.test(customerId)) return res.status(400).json({ error: 'Ongeldige klant.' });
      titles = titles || new EntryTitles({ client: timeService.client, pool: timeService.pool });
      const found = await titles.forCustomer(customerId, { all: req.query.alles === '1' });
      const suggestions = req.query.alles === '1' ? {} : await timeService.suggest(customerId, found, await defaultExcluded((await getFs()).excludedUsers)).catch((e) => { console.warn('[uren] voorstellen mislukt:', e.message); return {}; });
      res.set('Cache-Control', 'no-store').json({ titles: found, suggestions });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.get('/margins/customer-deals', async (req, res) => {
    try {
      const customerId = String(req.query.customerId || '');
      if (!timeService || !/^[A-Za-z0-9-]{1,64}$/.test(customerId)) return res.status(400).json({ error: 'Ongeldige klant.' });
      res.set('Cache-Control', 'no-store').json({ deals: await timeService.customerDeals(customerId) });
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  // Voorstellen goedkeuren (meerdere registraties tegelijk), en dat ongedaan maken
  const ID = /^[A-Za-z0-9-]{1,64}$/;
  router.post('/margins/assign-entries', express.json({ limit: '500kb' }), async (req, res) => {
    try {
      const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
      if (!timeService || !items.length || items.length > 1000 || !items.every((i) => i && ID.test(String(i.entryId || '')) && ID.test(String(i.projectId || '')))) return res.status(400).json({ error: 'Ongeldige gegevens.' });
      res.json(await timeService.assignEntries(items.map((i) => ({ entryId: String(i.entryId), projectId: String(i.projectId) }))));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  router.post('/margins/unassign-entries', express.json({ limit: '500kb' }), async (req, res) => {
    try {
      const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(String) : [];
      if (!timeService || !ids.length || ids.length > 1000 || !ids.every((i) => ID.test(i))) return res.status(400).json({ error: 'Ongeldige gegevens.' });
      res.json(await timeService.unassignEntries(ids));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  router.post('/margins/assign-entry', express.json(), async (req, res) => {
    try {
      const { entryId, projectId } = req.body || {};
      if (!timeService || !/^[A-Za-z0-9-]{1,64}$/.test(String(entryId || '')) || !/^[A-Za-z0-9-]{1,64}$/.test(String(projectId || ''))) return res.status(400).json({ error: 'Ongeldige gegevens.' });
      res.json(await timeService.assignEntry(entryId, projectId));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  // Uren die bij geen offerte horen: regieproject maken, daarna te kiezen in de lijst
  router.post('/margins/regie-project', express.json({ limit: '200kb' }), async (req, res) => {
    try {
      if (!regieProjects) return res.status(503).json({ error: 'Niet beschikbaar.' });
      res.json(await regieProjects.create(req.body || {}, (req.user && req.user.name) || null));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  // Gewonnen deal zonder project: project aanmaken, daarna te kiezen in de lijst
  router.post('/margins/deal-project', express.json({ limit: '200kb' }), async (req, res) => {
    try {
      if (!regieProjects) return res.status(503).json({ error: 'Niet beschikbaar.' });
      res.json(await regieProjects.createForDeal(req.body || {}, (req.user && req.user.name) || null));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  // Gewonnen deals zonder project, met wat er al gefactureerd is (Kanban)
  router.get('/deals-zonder-project', async (req, res) => {
    try { res.set('Cache-Control', 'no-store').json(noProject ? await noProject.list() : { items: [], loading: 0 }); } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.post('/deals-zonder-project/overslaan', express.json(), async (req, res) => {
    try {
      if (!noProject) return res.status(503).json({ error: 'Niet beschikbaar.' });
      res.json(await noProject.skip((req.body || {}).dealId, (req.user && req.user.name) || null));
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
  router.post('/margins/refresh', async (req, res) => {
    try {
      if (!timeService) return res.json({ skipped: true });
      res.json(await timeService.run({ force: true }));
    } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // Kostprijs niet nodig: niet meer melden bij "Ontbrekende bedragen"
  router.post('/cost-ignore', express.json(), async (req, res) => {
    try {
      const { dealId, ignore } = req.body || {};
      if (!/^[A-Za-z0-9-]{1,64}$/.test(String(dealId || '')) || typeof ignore !== 'boolean') return res.status(400).json({ error: 'Ongeldige gegevens.' });
      return res.json(await setCostIgnored(financeService.pool, dealId, ignore, (req.user && req.user.name) || null));
    } catch (err) { return res.status(err.status || 502).json({ error: err.message }); }
  });

  // Bijkomende kostprijs van een deal (leeg of 0 = wissen)
  router.post('/extra-cost', express.json(), async (req, res) => {
    try {
      const { dealId, amount, note, author } = req.body || {};
      if (!/^[A-Za-z0-9-]{1,64}$/.test(String(dealId || ''))) return res.status(400).json({ error: 'Ongeldige deal.' });
      const n = parseAmount(amount, { signed: true });
      if (n === null) return res.status(400).json({ error: 'Geef een geldig bedrag in, bijvoorbeeld 1250,50 of -500.' });
      const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) || null : null);
      const extraCost = await setExtraCost(financeService.pool, dealId, { amount: n, note: text(note, 300), author: (req.user && req.user.name) || text(author, 80) });
      return res.json({ ok: true, extraCost });
    } catch (err) { return res.status(err.status || 502).json({ error: err.message }); }
  });

  // Aankopen per leverancier, laatste jaren (Yuki)
  router.get('/leveranciers', async (req, res) => {
    try { res.set('Cache-Control', 'no-store').json(supplierTurnover ? await supplierTurnover.overview({ force: req.query.opnieuw === '1' }) : { configured: false }); } catch (err) { res.status(502).json({ error: err.message }); }
  });

  // Bedrijfscijfers uit Yuki (week / maand / jaar + balansratio's)
  router.get('/yuki', async (req, res) => {
    try {
      if (!yukiService) return res.json({ configured: false });
      res.json(await yukiService.summary(yearOf(req.query.year)));
    } catch (err) { res.status(502).json({ error: err.message }); }
  });

  return router;
}

module.exports = buildFinanceRouter;
