/**
 * Vaste bedrijfshandtekening voor klantmails (HTML), in dezelfde stijl als de Outlook-handtekening:
 * logo links, oranje scheidingslijn, groene accenten. Het logo gaat als inline-bijlage mee (cid),
 * zodat het niet van een externe server geladen moet worden.
 */
const fs = require('fs');
const path = require('path');

const LOGO_CID = 'ecofinity-logo';
const GREEN = '#6BA82E';
const ORANGE = '#F7941D';

const DEFAULT_SIGNATURE = {
  greeting: 'Met vriendelijke groeten,',
  name: 'Het Ecofinity-team',
  title: 'Energie Experts',
  phone: '+32 55 49 58 65',
  email: 'info@ecofinity.eu',
  website: 'ecofinity.eu',
  address: 'Ecofinity BV · Riedeplein 15 · 9660 Brakel',
  services: 'Zonnepanelen · Batterijen · Warmtepompen · Airco · Laadinfrastructuur · Energiemanagement',
};
const FIELDS = Object.keys(DEFAULT_SIGNATURE);

/** Opgeslagen waarden aanvullen met de standaard; lege velden blijven leeg (= regel weglaten). */
function normalizeSignature(v) {
  const src = v && typeof v === 'object' ? v : {};
  const out = {};
  for (const k of FIELDS) out[k] = src[k] == null ? DEFAULT_SIGNATURE[k] : String(src[k]).trim().slice(0, 200);
  return out;
}

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Tijdelijke melding boven de handtekening (bv. sluitingsperiode), gezet door ClosureService. */
let _notice = null;
function setNotice(html) { _notice = html || null; }
function currentNotice() { return _notice; }

/** HTML van de handtekening. logoSrc: standaard de inline-bijlage (cid). notice:false = zonder sluitingsmelding. */
function signatureHtml(sig, logoSrc = `cid:${LOGO_CID}`, { notice = true } = {}) {
  const s = normalizeSignature(sig);
  const pre = notice && _notice ? _notice : '';
  const lbl = (t) => `<b style="color:${ORANGE};">${t}</b>&nbsp;`;
  const link = 'color:#333333;text-decoration:none;';
  const web = s.website.replace(/^https?:\/\//, '');
  const contact = [
    s.phone ? `${lbl('T')}${esc(s.phone)}` : '',
    [s.email ? `${lbl('E')}<a href="mailto:${esc(s.email)}" style="${link}">${esc(s.email)}</a>` : '',
      web ? `${lbl('W')}<a href="https://${esc(web)}" style="${link}">${esc(web)}</a>` : ''].filter(Boolean).join('&nbsp;&nbsp;'),
    s.address ? esc(s.address) : '',
  ].filter(Boolean).map((l) => `<div>${l}</div>`).join('');
  return `${pre}<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222222;margin-top:18px;">
${s.greeting ? `<div style="margin-bottom:14px;">${esc(s.greeting)}</div>` : ''}
<table cellpadding="0" cellspacing="0" border="0" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#333333;line-height:1.45;">
<tr>
<td style="padding-right:6px;vertical-align:middle;"><img src="${logoSrc}" width="150" alt="Ecofinity" style="display:block;border:0;width:150px;height:auto;"></td>
<td style="border-left:3px solid ${ORANGE};padding-left:14px;vertical-align:middle;">
${s.name ? `<div style="font-size:15px;font-weight:bold;color:#222222;">${esc(s.name)}</div>` : ''}
${s.title ? `<div style="color:${GREEN};margin-bottom:6px;">${esc(s.title)}</div>` : ''}
${contact}
</td>
</tr>
${s.services ? `<tr><td colspan="2" style="padding-top:8px;color:${GREEN};font-size:12px;">${esc(s.services)}</td></tr>` : ''}
</table>
</div>`;
}

let _logo = null;
/** Inline-bijlage voor Microsoft Graph (fileAttachment met contentId). */
function logoAttachment() {
  if (!_logo) _logo = fs.readFileSync(path.join(__dirname, 'assets', 'ecofinity-logo.png')).toString('base64');
  return { name: 'ecofinity-logo.png', contentType: 'image/png', contentBytes: _logo, contentId: LOGO_CID, isInline: true };
}

module.exports = { DEFAULT_SIGNATURE, FIELDS, LOGO_CID, normalizeSignature, signatureHtml, logoAttachment, setNotice, currentNotice };
