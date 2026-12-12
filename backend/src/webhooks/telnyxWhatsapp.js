/**
 * Antwoorden van klanten op de WhatsApp-herinnering, via Telnyx.
 *
 * Beveiliging: Telnyx ondertekent elke webhook met Ed25519 over "{telnyx-timestamp}|{ruwe body}".
 * We controleren dat met de publieke sleutel van het Telnyx-account (Render: TELNYX_PUBLIC_KEY,
 * te vinden in Telnyx onder Keys & Credentials → Public Key). Zonder die sleutel nemen we niets aan.
 */
const crypto = require('crypto');
const express = require('express');

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TOLERANCE_S = 300;

function verifyTelnyx({ rawBody, signature, timestamp, publicKey, now = Date.now() }) {
  if (!rawBody || !signature || !timestamp || !publicKey) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > TOLERANCE_S) return false;
  try {
    const raw = Buffer.from(publicKey, 'base64');
    const key = crypto.createPublicKey({ key: raw.length === 32 ? Buffer.concat([SPKI_PREFIX, raw]) : raw, format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.concat([Buffer.from(`${timestamp}|`), Buffer.from(rawBody)]), key, Buffer.from(signature, 'base64'));
  } catch (e) {
    return false;
  }
}

/** Afzender + tekst uit een inkomend bericht (gewone tekst of tik op een knop). */
function parseInbound(event) {
  const d = event && event.data;
  if (!d || d.event_type !== 'message.received') return null;
  const p = d.payload || {};
  const from = (p.from && (p.from.phone_number || p.from)) || null;
  const b = p.body || {};
  const text = (b.button && (b.button.text || b.button.payload))
    || (b.interactive && b.interactive.button_reply && b.interactive.button_reply.title)
    || (b.text && (b.text.body || b.text))
    || (typeof p.text === 'string' ? p.text : null);
  if (!from || typeof from !== 'string') return null;
  return { from, text: typeof text === 'string' ? text : '' };
}

function buildTelnyxWhatsappRouter({ notices, publicKey = process.env.TELNYX_PUBLIC_KEY }) {
  const router = express.Router();
  router.post('/telnyx-whatsapp', async (req, res) => {
    if (!publicKey) { console.warn('[whatsapp] webhook genegeerd: TELNYX_PUBLIC_KEY ontbreekt op Render'); return res.status(503).send('niet ingesteld'); }
    const ok = verifyTelnyx({ rawBody: req.rawBody, signature: req.get('telnyx-signature-ed25519'), timestamp: req.get('telnyx-timestamp'), publicKey });
    if (!ok) return res.status(401).send('ongeldige handtekening');
    res.status(200).send('ok');
    try {
      const msg = parseInbound(req.body);
      if (msg && notices) {
        const r = await notices.handleReply(msg);
        if (r && r.matched) console.log(`[whatsapp] antwoord op herinnering (${r.reply}) voor afspraak ${r.eventId}`);
      }
    } catch (err) {
      console.warn('[whatsapp] antwoord verwerken mislukt:', err.message);
    }
  });
  return router;
}

module.exports = { buildTelnyxWhatsappRouter, verifyTelnyx, parseInbound };
