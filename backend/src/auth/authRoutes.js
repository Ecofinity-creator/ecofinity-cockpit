const express = require('express');

/**
 * Bescherming van de cockpit + /api/auth-routes.
 *
 * requireLogin: elke /api- en /admin-aanvraag moet een geldig "Authorization: Bearer <token>" hebben,
 * behalve de uitzonderingen hieronder (aanmelden zelf, Teamleader-webhooks/OAuth en de cron-sync).
 */
const PUBLIC = [
  (req) => req.method === 'OPTIONS',
  (req) => req.originalUrl.startsWith('/api/auth/'),
  // "↗ TL"-knop: gewone link (geen header mogelijk), stuurt enkel door naar Teamleader
  (req) => req.method === 'GET' && /^\/api\/deals\/[A-Za-z0-9-]+\/teamleader(\?|$)/.test(req.originalUrl),
  // cron-job.org: start enkel een synchronisatie, geeft geen gegevens terug
  (req) => req.method === 'POST' && req.originalUrl.split('?')[0] === '/admin/sync-now',
];

function tokenOf(req) {
  const h = req.get('authorization') || '';
  const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(h);
  return m ? m[1].toLowerCase() : null;
}

function buildRequireLogin(authService, allowedOrigins) {
  return async (req, res, next) => {
    if (PUBLIC.some((f) => f(req))) return next();
    try {
      // Overgang: zolang er nog geen enkele gebruiker bestaat, blijft de cockpit open (zoals voordien)
      // zodat de eerste beheerder aangemaakt kan worden. Daarna is aanmelden verplicht.
      if ((await authService.userCount()) === 0) return next();
      const user = await authService.verify(tokenOf(req));
      if (!user) {
        // CORS-header meegeven zodat de cockpit de 401 kan lezen (en het aanmeldscherm toont)
        const origin = req.get('origin');
        if (origin && allowedOrigins.includes(origin)) { res.set('Access-Control-Allow-Origin', origin); res.set('Vary', 'Origin'); }
        return res.status(401).json({ error: 'Niet aangemeld.', login: true });
      }
      req.user = user;
      // technische diagnose (/admin) enkel voor beheerders (cron sync-now is hierboven al vrijgesteld)
      if (req.originalUrl.startsWith('/admin') && user.role !== 'admin') return res.status(403).json({ error: 'Enkel voor beheerders.' });
      next();
    } catch (e) { next(e); }
  };
}

function buildAuthRouter({ authService, microsoftLogin = null }) {
  const router = express.Router();
  router.use(express.json());
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const ipOf = (req) => req.ip || 'onbekend';
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) { res.status(e.status && e.status < 600 ? e.status : 500).json({ error: e.message }); }
  };
  const authed = async (req) => {
    const user = await authService.verify(tokenOf(req));
    if (!user) throw Object.assign(new Error('Niet aangemeld.'), { status: 401 });
    return user;
  };
  const admin = async (req) => {
    const user = await authed(req);
    if (user.role !== 'admin') throw Object.assign(new Error('Enkel voor beheerders.'), { status: 403 });
    return user;
  };

  router.get('/status', wrap(async (req, res) => res.json(await authService.status())));
  router.post('/setup', wrap(async (req, res) => res.json(await authService.setup(req.body || {}, ipOf(req)))));
  router.post('/login', wrap(async (req, res) => res.json(await authService.login(req.body || {}, ipOf(req)))));
  router.post('/login/mfa', wrap(async (req, res) => res.json(await authService.loginMfa(req.body || {}, ipOf(req)))));

  // Aanmelden met Microsoft (enkel als MS_LOGIN=on, zie microsoftLogin.js)
  const ms = () => { if (!microsoftLogin) throw Object.assign(new Error('Aanmelden met Microsoft staat niet aan.'), { status: 404 }); return microsoftLogin; };
  router.get('/microsoft/start', wrap(async (req, res) => {
    const { url, cookie } = ms().start(req.query.return);
    res.set('Set-Cookie', cookie);
    res.redirect(302, url);
  }));
  router.get('/microsoft/callback', async (req, res) => {
    if (!microsoftLogin) return res.status(404).send('Aanmelden met Microsoft staat niet aan.');
    const r = await microsoftLogin.callback(req.query || {}, req);
    res.set('Set-Cookie', 'ecof_ms_state=; Path=/api/auth/microsoft; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
    if (r.redirect) return res.redirect(302, r.redirect);
    res.status(400).type('text/plain; charset=utf-8').send(r.error || 'Aanmelden mislukt.');
  });
  router.post('/microsoft/exchange', wrap(async (req, res) => res.json(ms().exchange((req.body || {}).code))));

  // Tweestapsverificatie beheren (aangemeld)
  router.post('/mfa/setup', wrap(async (req, res) => res.json(await authService.startMfaSetup(await authed(req)))));
  router.post('/mfa/enable', wrap(async (req, res) => res.json(await authService.enableMfa(await authed(req), req.body || {}, tokenOf(req)))));
  router.post('/mfa/disable', wrap(async (req, res) => { await authService.disableMfa(await authed(req), req.body || {}); res.json({ ok: true }); }));
  router.post('/mfa/policy', wrap(async (req, res) => res.json(await authService.setMfaPolicy(req.body || {}, await admin(req)))));

  router.post('/logout', wrap(async (req, res) => { await authService.logout(tokenOf(req)); res.json({ ok: true }); }));
  router.get('/me', wrap(async (req, res) => res.json({ user: await authed(req) })));
  router.post('/password', wrap(async (req, res) => {
    const user = await authed(req);
    await authService.changeOwnPassword(user, req.body || {});
    res.json({ ok: true });
  }));
  router.get('/users', wrap(async (req, res) => { await admin(req); res.json({ users: await authService.listUsers() }); }));
  router.post('/users', wrap(async (req, res) => { await admin(req); res.json({ user: await authService.createUser(req.body || {}) }); }));
  router.post('/users/:id', wrap(async (req, res) => {
    const actor = await admin(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ongeldige gebruiker.' });
    const user = await authService.updateUser(id, req.body || {}, actor);
    res.json({ ok: true, user });
  }));
  return router;
}

module.exports = { buildRequireLogin, buildAuthRouter, tokenOf };
