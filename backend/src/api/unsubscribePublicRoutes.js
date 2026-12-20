const express = require('express');
const fs = require('fs');
const path = require('path');

let LOGO = '';
try { LOGO = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, '..', 'mail', 'assets', 'ecofinity-logo.png')).toString('base64')}`; } catch (e) { /* zonder logo */ }
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(body) {
  return `<!DOCTYPE html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Uitschrijven – Ecofinity</title>
<style>body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#f3f5f0;color:#1f2a1c}
.wrap{max-width:520px;margin:0 auto;padding:24px 16px 48px}.logo{text-align:center}.logo img{width:180px;max-width:60%;height:auto}
.card{background:#fff;border:1px solid #e1e6dc;border-radius:14px;padding:20px;margin-top:16px}h1{font-size:20px;margin:0 0 8px}p{line-height:1.5}
button{margin-top:12px;width:100%;font-size:17px;font-weight:700;padding:14px;border:0;border-radius:10px;background:#5E9E3A;color:#fff;cursor:pointer}
.ok{background:#EAF5E2;color:#2f6417;border-radius:10px;padding:12px}.muted{color:#6b7566;font-size:13px}</style></head>
<body><div class="wrap"><div class="logo">${LOGO ? `<img src="${LOGO}" alt="Ecofinity">` : '<b>ECOFINITY</b>'}</div><div class="card">${body}</div></div></body></html>`;
}

/**
 * Publieke uitschrijfpagina (geen login): /uitschrijven/<token>
 * GET toont enkel een knop (linkscanners van mailservers mogen niemand per ongeluk uitschrijven); POST schrijft uit.
 */
function buildUnsubscribeRouter({ mailing }) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Robots-Tag', 'noindex'); next(); });
  router.get('/:token', async (req, res) => {
    const r = await mailing.recipientByToken(req.params.token).catch(() => null);
    if (!r) return res.status(404).send(page('<h1>Link niet geldig</h1><p>Deze uitschrijflink is niet (meer) geldig. Wil je geen mails meer van ons? Antwoord dan gewoon op onze mail of mail naar info@ecofinity.eu.</p>'));
    if (r.unsubscribed_at) return res.send(page(`<div class="ok">✓ ${esc(r.email)} is uitgeschreven.</div><p class="muted">Je ontvangt geen nieuws en acties meer van Ecofinity. Mails over je eigen installatie of dossier blijf je wel krijgen.</p>`));
    return res.send(page(`<h1>Uitschrijven</h1><p>Wil je geen nieuws en acties meer ontvangen van Ecofinity op <b>${esc(r.email)}</b>?</p>
      <form method="post"><button type="submit">Ja, schrijf me uit</button></form>
      <p class="muted">Mails over je eigen installatie of dossier blijf je wel krijgen.</p>`));
  });
  router.post('/:token', async (req, res) => {
    try {
      const out = await mailing.unsubscribe(req.params.token);
      return res.send(page(`<div class="ok">✓ ${esc(out.email)} is uitgeschreven.</div><p class="muted">Je ontvangt geen nieuws en acties meer van Ecofinity. Mails over je eigen installatie of dossier blijf je wel krijgen.</p>`));
    } catch (e) {
      return res.status(e.status === 404 ? 404 : 500).send(page(`<h1>Dat lukte niet</h1><p>${esc(e.status === 404 ? e.message : 'Er ging iets mis. Probeer later opnieuw of mail naar info@ecofinity.eu.')}</p>`));
    }
  });
  return router;
}

module.exports = buildUnsubscribeRouter;
